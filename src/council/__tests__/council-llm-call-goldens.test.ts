/**
 * Call goldens for `createCouncilLLM` ahead of its phase-2 split
 * (docs/superpowers/plans/2026-12-20-council-llm-split.md, commit 1).
 *
 * Each golden drives one method arm through a mocked `streamText` and records,
 * normalized: the `streamText` arguments, the return value (or thrown message),
 * billing (onUsage, usage_events rows, cost-log rows, stats.calls/stats.cost),
 * `generate` diagnostics, failure records (interaction sink, logger, console)
 * and tool traces. Current behaviour, not a spec — including the arms the
 * phase-1 coverage run left uncovered (mock bypass, debate/research failure,
 * internet-first gap, URL-without-browser gap, MCP filter/failure, billing
 * failure, block warnings).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

type Part = Record<string, unknown>;
interface Script {
  parts: Part[];
  /** Resolved/rejected as `result.output` (structured calls). */
  output?: () => Promise<unknown>;
}

const USAGE = { inputTokens: 120, outputTokens: 30, inputTokenDetails: { cacheReadTokens: 20 } };
const FINISH: Part = { type: "finish", finishReason: "stop", totalUsage: USAGE };

let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "council-llm-goldens-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_CACHE_AFFINITY", "");
  vi.stubEnv("MUONROI_COUNCIL_DEBUG_LOG", "");
  vi.stubEnv("TAVILY_API_KEY", "");
});

afterEach(() => {
  // biome-ignore lint/suspicious/noExplicitAny: test-only global reset
  (globalThis as any).__muonroiMockLlm = undefined;
  for (const m of [
    "ai",
    "../../providers/runtime.js",
    "../../storage/index.js",
    "../../usage/cost-log.js",
    "../../tools/registry.js",
    "../../mcp/runtime.js",
    "../../mcp/mcp-keychain.js",
    "../../utils/logger.js",
    "../interaction-sink.js",
    "../cost.js",
  ]) {
    vi.doUnmock(m);
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

/** Replace timing/identity values with stable placeholders, recursively. */
function scrub(value: unknown, key = ""): unknown {
  if (["durationMs", "ts", "blockedAt"].includes(key) && typeof value === "number") return "<n>";
  if (value instanceof AbortSignal) return `<signal aborted=${value.aborted}>`;
  if (value instanceof Error) return `<${value.name}: ${value.message}>`;
  if (typeof value === "function") return "<fn>";
  if (Array.isArray(value)) return value.map((v) => scrub(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object).sort()) out[k] = scrub((value as Record<string, unknown>)[k], k);
    return out;
  }
  return value;
}

/** streamText args with model/tools/callbacks reduced to observable facts. */
async function normArgs(a: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(a).sort()) {
    const v = a[k];
    if (k === "model") out[k] = "<model>";
    else if (k === "tools") out[k] = Object.keys(v as object).sort();
    else if (k === "output") out[k] = "<output>";
    else if (k === "stopWhen") {
      const stop = v as (s: { steps: unknown[] }) => boolean | Promise<boolean>;
      out[k] = {
        at2: await stop({ steps: [{}, {}] }),
        at15: await stop({ steps: Array.from({ length: 15 }, () => ({})) }),
      };
    } else if (k === "prepareStep") {
      const prep = v as (o: { stepNumber: number; messages: unknown[] }) => unknown;
      const msgs = [{ role: "user", content: "x" }];
      out[k] = {
        step0: await prep({ stepNumber: 0, messages: msgs }),
        step1: await prep({ stepNumber: 1, messages: msgs }),
      };
    } else out[k] = scrub(v, k);
  }
  return out;
}

interface SetupOpts {
  sessionId?: string;
  cacheSessionId?: string;
  mcp?: "none" | "tools" | "fail";
  mcpCloseFails?: boolean;
  builtinsThrow?: boolean;
  costThrows?: boolean;
  bashCleanupFails?: boolean;
}

async function setup(scripts: Script[], opts: SetupOpts = {}) {
  const captured: Array<Record<string, unknown>> = [];
  vi.doMock("ai", async (importOriginal) => ({
    ...(await importOriginal<typeof import("ai")>()),
    streamText: vi.fn().mockImplementation((args: Record<string, unknown>) => {
      captured.push(args);
      const script = scripts.shift() ?? { parts: [FINISH] };
      return {
        fullStream: (async function* () {
          for (const p of script.parts) yield p;
        })(),
        ...(script.output ? { output: script.output() } : {}),
      };
    }),
  }));
  vi.doMock("../../providers/runtime.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../providers/runtime.js")>()),
    hasProviderFactory: () => true,
    detectProviderForModel: () => "openai",
    resolveModelRuntime: vi.fn((modelId: string) => ({
      model: {},
      modelId,
      modelInfo: { id: `${modelId}-resolved`, provider: "openai" },
      providerOptions: { openai: { store: false } },
    })),
  }));
  const recordUsageEvent = vi.fn();
  vi.doMock("../../storage/index.js", () => ({ logInteraction: vi.fn(), recordUsageEvent }));
  const appendCostLog = vi.fn().mockResolvedValue(undefined);
  vi.doMock("../../usage/cost-log.js", () => ({ appendCostLog }));
  const logCouncilInteraction = vi.fn();
  vi.doMock("../interaction-sink.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../interaction-sink.js")>()),
    logCouncilInteraction,
  }));
  const tool = (name: string) => ({ description: name, inputSchema: z.object({}), execute: async () => name });
  vi.doMock("../../tools/registry.js", () => ({
    createBuiltinTools: vi.fn(() => {
      if (opts.builtinsThrow) throw new Error("registry exploded");
      return { bash: tool("bash"), fetch_url: tool("fetch_url"), grep: tool("grep"), read_file: tool("read_file") };
    }),
  }));
  const mcpClose = vi.fn(() => (opts.mcpCloseFails ? Promise.reject(new Error("close failed")) : Promise.resolve()));
  vi.doMock("../../mcp/runtime.js", () => ({
    buildMcpToolSet: vi.fn(async () => {
      if (opts.mcp === "fail") throw new Error("mcp spawn failed");
      const tools =
        opts.mcp === "tools" ? { tavily_search: tool("tavily_search"), github_issue: tool("github_issue") } : {};
      return { tools, errors: [], close: mcpClose };
    }),
  }));
  vi.doMock("../../mcp/mcp-keychain.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../mcp/mcp-keychain.js")>()),
    getMcpKey: vi.fn().mockResolvedValue(undefined),
  }));
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  vi.doMock("../../utils/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/logger.js")>()),
    logger,
  }));
  if (opts.costThrows) {
    vi.doMock("../cost.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../cost.js")>()),
      addCouncilCallCost: vi.fn(() => {
        throw new Error("cost table missing");
      }),
    }));
  }
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const bashCleanup = vi.fn(() =>
    opts.bashCleanupFails ? Promise.reject(new Error("fork cleanup failed")) : Promise.resolve(),
  );
  const bash = { fork: () => ({ cleanup: bashCleanup }) };
  const { createCouncilLLM } = await import("../llm.js");
  const stats: Record<string, unknown> = { calls: 0, startMs: 0, phases: [] };
  const toolResults: unknown[] = [];
  const llm = createCouncilLLM(
    // biome-ignore lint/suspicious/noExplicitAny: minimal BashTool/mode stubs
    bash as any,
    // biome-ignore lint/suspicious/noExplicitAny: minimal BashTool/mode stubs
    "agent" as any,
    "sessionId" in opts ? opts.sessionId : "sess-g",
    // biome-ignore lint/suspicious/noExplicitAny: plain stats object
    stats as any,
    (r) => {
      toolResults.push(r);
    },
    opts.cacheSessionId,
  );
  const usage: unknown[] = [];
  const traces: string[] = [];
  const record = async (result: unknown) =>
    scrub({
      result,
      streamText: await Promise.all(captured.map(normArgs)),
      onUsage: usage,
      stats: { calls: stats.calls, cost: stats.cost },
      usageEvents: recordUsageEvent.mock.calls,
      costLog: appendCostLog.mock.calls.map((c) => c[0]),
      interactions: logCouncilInteraction.mock.calls,
      loggerError: logger.error.mock.calls,
      loggerDebug: logger.debug.mock.calls.filter((c) => c[0] === "mcp"),
      consoleError: consoleError.mock.calls,
      toolResults,
      traces,
      mcpCloseCalls: mcpClose.mock.calls.length,
      bashCleanupCalls: bashCleanup.mock.calls.length,
    });
  return {
    // generateStructured / isModelBlocked / takeModelBlockWarning are optional on CouncilLLM.
    llm: llm as Required<typeof llm>,
    record,
    onUsage: (u: unknown) => {
      usage.push(u);
    },
    trace: (t: string) => {
      traces.push(t);
    },
  };
}

const text = (t: string): Part => ({ type: "text-delta", text: t });
const errorPart = (msg: string): Part => ({ type: "error", error: new Error(msg) });
const setMock = (reply: string) => {
  // biome-ignore lint/suspicious/noExplicitAny: test-only global
  (globalThis as any).__muonroiMockLlm = { complete: vi.fn(async () => ({ text: reply })) };
};

describe("createCouncilLLM call goldens — generate", () => {
  it("G1 success: stream args, billing, diagnostics", async () => {
    const { llm, record, onUsage } = await setup([
      { parts: [{ type: "reasoning-delta", text: "hmm" }, text("<think>x</think>"), text("hello"), FINISH] },
    ]);
    const diags: unknown[] = [];
    const out = await llm.generate("golden-model", "SYS", "PROMPT", 2048, onUsage, undefined, (d) =>
      diags.push({ ...d }),
    );
    expect({ ...((await record(out)) as object), diagnostics: scrub(diags) }).toMatchSnapshot();
  });

  it("G2 mock bypass", async () => {
    setMock("<think>t</think>mocked");
    const { llm, record } = await setup([]);
    const diags: unknown[] = [];
    const out = await llm.generate("golden-model", "SYS", "PROMPT", 4096, undefined, undefined, (d) =>
      diags.push({ ...d }),
    );
    expect({ ...((await record(out)) as object), diagnostics: scrub(diags) }).toMatchSnapshot();
  });

  it("G3 provider error: throws, diagnostics + failure records; a throwing onDiagnostics is logged", async () => {
    const { llm, record } = await setup([{ parts: [text("par"), errorPart("upstream 400 bad request")] }]);
    const err = await llm
      .generate("golden-model", "SYS", "PROMPT", 4096, undefined, undefined, () => {
        throw new Error("sink broke");
      })
      .then(
        () => "resolved",
        (e: unknown) => e,
      );
    expect(await record(err)).toMatchSnapshot();
  });

  it("G4 billing failure is logged, the call still returns", async () => {
    const { llm, record } = await setup([{ parts: [text("fine"), FINISH] }], { costThrows: true });
    const out = await llm.generate("golden-model", "SYS", "PROMPT");
    expect(await record(out)).toMatchSnapshot();
  });
});

describe("createCouncilLLM call goldens — generateStructured", () => {
  const schema = z.object({ verdict: z.string() });

  it("G5 success", async () => {
    const { llm, record, onUsage } = await setup([
      { parts: [text('{"verdict":"ok"}'), FINISH], output: async () => ({ verdict: "ok" }) },
    ]);
    const out = await llm.generateStructured("golden-model", "SYS", "PROMPT", schema, undefined, onUsage);
    expect(await record(out)).toMatchSnapshot();
  });

  it("G6 schema failure after a finished stream is billed, then thrown", async () => {
    const { llm, record, onUsage } = await setup([
      {
        parts: [text("not json"), FINISH],
        output: () =>
          Promise.reject(Object.assign(new Error("No object generated"), { name: "NoObjectGeneratedError" })),
      },
    ]);
    const err = await llm.generateStructured("golden-model", "SYS", "PROMPT", schema, undefined, onUsage).then(
      () => "resolved",
      (e: unknown) => e,
    );
    expect(await record(err)).toMatchSnapshot();
  });

  it("G7 stream error is not billed, then thrown", async () => {
    const { llm, record } = await setup([{ parts: [errorPart("socket reset")] }]);
    const err = await llm.generateStructured("golden-model", "SYS", "PROMPT", schema).then(
      () => "resolved",
      (e: unknown) => e,
    );
    expect(await record(err)).toMatchSnapshot();
  });

  it("G8 mock bypass throws", async () => {
    setMock("{}");
    const { llm, record } = await setup([]);
    const err = await llm.generateStructured("golden-model", "SYS", "PROMPT", schema).then(
      () => "resolved",
      (e: unknown) => e,
    );
    expect(await record(err)).toMatchSnapshot();
  });
});

describe("createCouncilLLM call goldens — debate", () => {
  it("G9 success without tools", async () => {
    const { llm, record, onUsage, trace } = await setup([{ parts: [text("<think>a</think>argument"), FINISH] }]);
    const out = await llm.debate("golden-model", "SYS", "PROMPT", undefined, trace, undefined, onUsage);
    expect(await record(out)).toMatchSnapshot();
  });

  it("G10 verification tools: builtin allowlist + MCP web filter, tool evidence + traces", async () => {
    const { llm, record, onUsage, trace } = await setup(
      [
        {
          parts: [
            { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } },
            { type: "tool-result", toolCallId: "c1", output: "hit" },
            text("verified"),
            FINISH,
          ],
        },
      ],
      { mcp: "tools", mcpCloseFails: true },
    );
    const out = await llm.debate(
      "golden-model",
      "SYS",
      "PROMPT",
      undefined,
      trace,
      { enableVerificationTools: true },
      onUsage,
    );
    expect(await record(out)).toMatchSnapshot();
  });

  it("G11 MCP discovery failure keeps builtins", async () => {
    const { llm, record } = await setup([{ parts: [text("ok"), FINISH] }], { mcp: "fail" });
    const out = await llm.debate("golden-model", "SYS", "PROMPT", undefined, undefined, {
      enableVerificationTools: true,
    });
    expect(await record(out)).toMatchSnapshot();
  });

  it("G12 toolset build failure runs without tools", async () => {
    const { llm, record } = await setup([{ parts: [text("ok"), FINISH] }], { builtinsThrow: true });
    const out = await llm.debate("golden-model", "SYS", "PROMPT", undefined, undefined, {
      enableVerificationTools: true,
    });
    expect(await record(out)).toMatchSnapshot();
  });

  it("G13 provider error degrades to a failed-turn string", async () => {
    const { llm, record } = await setup([{ parts: [errorPart("upstream refused the turn")] }], { mcp: "tools" });
    const out = await llm.debate("golden-model", "SYS", "PROMPT", undefined, undefined, {
      enableVerificationTools: true,
    });
    expect(await record(out)).toMatchSnapshot();
  });

  it("G14 mock bypass", async () => {
    setMock("<think>m</think>mock debate");
    const { llm, record } = await setup([]);
    const out = await llm.debate("golden-model", "SYS", "PROMPT");
    expect(await record(out)).toMatchSnapshot();
  });

  it("G15 inside /ideal: no-progress stopWhen", async () => {
    const { llm, record } = await setup([{ parts: [text("ok"), FINISH] }]);
    const { runInIdealScope } = await import("../../utils/ideal-run-scope.js");
    const out = await runInIdealScope(() =>
      llm.debate("golden-model", "SYS", "PROMPT", undefined, undefined, { enableVerificationTools: true }),
    );
    expect(await record(out)).toMatchSnapshot();
  });
});

describe("createCouncilLLM call goldens — research", () => {
  it("G16 success with context, internet-first gap warning", async () => {
    const { llm, record, onUsage, trace } = await setup([
      {
        parts: [
          { type: "tool-call", toolCallId: "r1", toolName: "read_file", input: { path: "a.ts" } },
          { type: "tool-result", toolCallId: "r1", output: "body" },
          text("<think>r</think>findings"),
          FINISH,
        ],
      },
    ]);
    const out = await llm.research("golden-model", "TOPIC", "CTX", undefined, trace, { internetFirst: true }, onUsage);
    expect(await record(out)).toMatchSnapshot();
  });

  it("G17 URL topic without a browser tool appends the URL gap", async () => {
    const { llm, record } = await setup(
      [
        {
          parts: [
            { type: "tool-call", toolCallId: "u1", toolName: "grep", input: { pattern: "page" } },
            { type: "tool-result", toolCallId: "u1", output: "none" },
            text("<think>u</think>url findings"),
            FINISH,
          ],
        },
      ],
      {
        mcp: "tools",
      },
    );
    const out = await llm.research("golden-model", "check https://example.test/page", "", undefined, undefined, {
      internetFirst: true,
    });
    expect(await record(out)).toMatchSnapshot();
  });

  it("G18 provider error degrades to the findings template; cleanup failures are logged", async () => {
    const { llm, record } = await setup([{ parts: [errorPart("gateway down")] }], {
      mcp: "tools",
      mcpCloseFails: true,
      bashCleanupFails: true,
    });
    const out = await llm.research("golden-model", "TOPIC", "");
    expect(await record(out)).toMatchSnapshot();
  });

  it("G19 mock bypass", async () => {
    setMock("<think>q</think>mock research");
    const { llm, record } = await setup([]);
    const out = await llm.research("golden-model", "TOPIC", "");
    expect(await record(out)).toMatchSnapshot();
  });

  it("G20 inside /ideal: no deadline, no-progress stopWhen", async () => {
    const { llm, record } = await setup([{ parts: [text("ok"), FINISH] }]);
    const { runInIdealScope } = await import("../../utils/ideal-run-scope.js");
    const out = await runInIdealScope(() => llm.research("golden-model", "TOPIC", ""));
    expect(await record(out)).toMatchSnapshot();
  });
});

describe("createCouncilLLM call goldens — block warnings and identities", () => {
  it("G21 isModelBlocked / takeModelBlockWarning read the session scope once", async () => {
    const { llm } = await setup([]);
    const { blockModel } = await import("../model-blocklist.js");
    expect(llm.isModelBlocked("golden-model")).toBe(false);
    expect(llm.takeModelBlockWarning("golden-model")).toBeUndefined();
    blockModel("sess-g", "golden-model", { statusCode: 403, reason: "not entitled" });
    blockModel("other-session", "other-model", { statusCode: 401, reason: "x" });
    expect(llm.isModelBlocked("golden-model")).toBe(true);
    expect(llm.isModelBlocked("other-model")).toBe(false);
    expect(llm.takeModelBlockWarning("golden-model")).toMatchSnapshot();
    expect(llm.takeModelBlockWarning("golden-model")).toBeUndefined();
  });

  it("G22 detached council: cache seed from cacheSessionId, no usage row, cost still billed", async () => {
    const { llm, record } = await setup(
      [{ parts: [text("a"), FINISH] }, { parts: [text("b"), FINISH] }, { parts: [text("c"), FINISH] }],
      { sessionId: undefined, cacheSessionId: "host-seed" },
    );
    const out = [
      await llm.generate("golden-model", "SYS", "PROMPT"),
      await llm.debate("golden-model", "SYS", "PROMPT"),
      await llm.research("golden-model", "TOPIC", ""),
    ];
    expect(await record(out)).toMatchSnapshot();
  });
});
