/**
 * Characterization of the llm.ts support helpers ahead of the council split
 * (docs/superpowers/plans/2026-12-19-council-split.md, Task 5):
 *   - runtime: ensureCouncilFactory's credential fallback, councilLlmTimeoutMs;
 *   - telemetry: emitToolTrace/truncate, wrapToolsWithEeCheck/capToolResult and
 *     logCouncilCost, driven through createCouncilLLM.debate with a mocked
 *     streamText (the round-tools.test.ts harness).
 * Pins the arms the rest of the suite never takes; current behaviour, not a spec.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FORKABLE_BASH = { fork: () => ({ cleanup: async () => {} }) };

function mockRuntime(over: Record<string, unknown> = {}) {
  vi.doMock("../../providers/runtime.js", () => ({
    detectProviderForModel: vi.fn().mockReturnValue("openai"),
    createProviderFactory: vi.fn().mockReturnValue({ factory: {} }),
    hasProviderFactory: vi.fn().mockReturnValue(true),
    createProviderFactoryAsync: vi.fn().mockResolvedValue({ factory: {} }),
    resolveModelRuntime: vi.fn().mockReturnValue({ model: {}, providerOptions: undefined }),
    shouldDropParam: vi.fn().mockReturnValue(false),
    resolveMaxOutputTokensParam: vi.fn((_rt: unknown, n: number) => ({ maxOutputTokens: n })),
    buildTurnProviderOptions: vi.fn().mockReturnValue(undefined),
    ...over,
  }));
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock("../../providers/runtime.js");
  vi.doUnmock("../../providers/keychain.js");
  vi.doUnmock("ai");
  vi.doUnmock("../../tools/registry.js");
  vi.doUnmock("../../mcp/runtime.js");
  vi.doUnmock("../../utils/settings.js");
  vi.doUnmock("../../ee/intercept.js");
  vi.doUnmock("../../usage/cost-log.js");
  vi.doUnmock("../../utils/logger.js");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ensureCouncilFactory credential fallback", () => {
  it("rethrows an unexpected key-load error instead of falling back to OAuth", async () => {
    const createAsync = vi.fn().mockResolvedValue({ factory: {} });
    mockRuntime({ hasProviderFactory: vi.fn().mockReturnValue(false), createProviderFactoryAsync: createAsync });
    vi.doMock("../../providers/keychain.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../providers/keychain.js")>();
      return { ...actual, loadKeyForProvider: vi.fn().mockRejectedValue(new Error("keychain locked")) };
    });
    const { ensureCouncilFactory } = await import("../llm.js");
    await expect(ensureCouncilFactory("openai" as never)).rejects.toThrow("keychain locked");
    expect(createAsync).not.toHaveBeenCalled();
  });

  it("builds an OAuth factory (no apiKey) when the key is simply missing", async () => {
    const createAsync = vi.fn().mockResolvedValue({ factory: {} });
    mockRuntime({ hasProviderFactory: vi.fn().mockReturnValue(false), createProviderFactoryAsync: createAsync });
    vi.doMock("../../providers/keychain.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../providers/keychain.js")>();
      return {
        ...actual,
        loadKeyForProvider: vi.fn().mockRejectedValue(new actual.ProviderKeyMissingError("xai" as never)),
      };
    });
    const { ensureCouncilFactory } = await import("../llm.js");
    await ensureCouncilFactory("xai" as never);
    expect(createAsync).toHaveBeenCalledWith("xai", {});
  });
});

describe("councilLlmTimeoutMs", () => {
  it("honours an in-range env value, falls back to 300s outside it, and is 0 inside /ideal", async () => {
    const { councilLlmTimeoutMs } = await import("../llm.js");
    // Same module instance as llm.js sees after vi.resetModules().
    const { runInIdealScope } = await import("../../utils/ideal-run-scope.js");
    vi.stubEnv("MUONROI_COUNCIL_LLM_TIMEOUT_MS", "90000");
    expect(councilLlmTimeoutMs()).toBe(90_000);
    expect(runInIdealScope(() => councilLlmTimeoutMs())).toBe(0);
    vi.stubEnv("MUONROI_COUNCIL_LLM_TIMEOUT_MS", "59999");
    expect(councilLlmTimeoutMs()).toBe(300_000);
    vi.stubEnv("MUONROI_COUNCIL_LLM_TIMEOUT_MS", "1800001");
    expect(councilLlmTimeoutMs()).toBe(300_000);
  });
});

describe("debate() tool telemetry", () => {
  it("caps oversized tool results, survives a failing EE intercept, traces calls, and logs a failed cost-log append", async () => {
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    vi.doMock("../../utils/logger.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../utils/logger.js")>();
      return { ...actual, logger };
    });
    mockRuntime();
    vi.doMock("../../providers/keychain.js", () => ({ loadKeyForProvider: vi.fn().mockResolvedValue("k") }));
    vi.doMock("../../ee/intercept.js", () => ({
      getDefaultEEClient: () => ({
        intercept: async () => {
          throw new Error("ee down");
        },
      }),
    }));
    vi.doMock("../../usage/cost-log.js", () => ({ appendCostLog: vi.fn().mockRejectedValue(new Error("disk full")) }));
    const bigString = "s".repeat(9000);
    const bigObject = { blob: "o".repeat(9000) };
    const cyclic: Record<string, unknown> = { name: "cyc" };
    cyclic.self = cyclic;
    vi.doMock("../../tools/registry.js", () => ({
      createBuiltinTools: vi.fn().mockReturnValue({
        grep: {
          execute: async (args: { mode?: string }) =>
            args.mode === "obj" ? bigObject : args.mode === "cyc" ? cyclic : bigString,
        },
        read_file: { execute: async () => null },
      }),
    }));
    vi.doMock("../../mcp/runtime.js", () => ({
      buildMcpToolSet: vi
        .fn()
        .mockResolvedValue({ tools: {}, errors: [], close: vi.fn().mockResolvedValue(undefined) }),
    }));
    vi.doMock("../../utils/settings.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../utils/settings.js")>();
      return {
        ...actual,
        loadMcpServers: vi.fn().mockReturnValue([]),
        getProviderStallTimeoutMs: vi.fn().mockReturnValue(0),
      };
    });
    const toolOutputs: unknown[] = [];
    vi.doMock("ai", async (importOriginal) => {
      const actual = await importOriginal<typeof import("ai")>();
      return {
        ...actual,
        stepCountIs: vi.fn().mockReturnValue({}),
        streamText: vi
          .fn()
          .mockImplementation(
            (args: { tools?: Record<string, { execute: (a: unknown, o: unknown) => Promise<unknown> }> }) => ({
              fullStream: (async function* () {
                for (const mode of ["str", "obj", "cyc"])
                  toolOutputs.push(await args.tools!.grep.execute({ mode }, {}));
                toolOutputs.push(await args.tools!.read_file.execute({}, {}));
                yield { type: "tool-call", toolCallId: "t1", toolName: "grep", input: { pattern: "p".repeat(3000) } };
                yield { type: "tool-result", toolCallId: "t1", output: "short" };
                yield { type: "text-delta", text: "verified" };
                yield { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 3, outputTokens: 2 } };
              })(),
            }),
          ),
      };
    });

    const { createCouncilLLM } = await import("../llm.js");
    const llm = createCouncilLLM(FORKABLE_BASH as never, "agent" as never, undefined, {
      calls: 0,
      startMs: Date.now(),
      phases: [],
    });
    const traces: string[] = [];
    const out = await llm.debate("gpt-stub", "system", "prompt", undefined, (t) => traces.push(t), {
      enableVerificationTools: true,
    });
    expect(out.text).toBe("verified");

    // capToolResult: string over 8000 is cut with a note; a large object becomes a preview;
    // an unserializable (cyclic) object and null pass through untouched.
    expect(toolOutputs[0]).toBe(`${"s".repeat(8000)}\n…[truncated to 8000 chars by council to protect context]`);
    expect(toolOutputs[1]).toMatchObject({ _truncated: true, _originalSize: JSON.stringify(bigObject).length });
    expect((toolOutputs[1] as { preview: string }).preview).toBe(`${JSON.stringify(bigObject).slice(0, 8000)}…`);
    expect(toolOutputs[2]).toBe(cyclic);
    expect(toolOutputs[3]).toBeNull();
    expect(logger.debug).toHaveBeenCalledWith("ee", "council EE PreToolUse intercept failed", {
      tool: "grep",
      error: "ee down",
    });
    expect(logger.debug).toHaveBeenCalledWith(
      "orchestrator",
      "council tool-result cap: serialize failed",
      expect.objectContaining({ error: expect.any(String) }),
    );

    // emitToolTrace/truncate: args over 2048 chars are cut, a short result is kept.
    expect(traces).toEqual([
      `[Council Tool Trace] tool=grep args=${JSON.stringify({ pattern: "p".repeat(3000) }).slice(0, 2048)}…[truncated] result=short`,
    ]);

    // logCouncilCost: a rejected cost-log append is logged, not thrown.
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        "storage",
        "council cost-log append failed",
        expect.objectContaining({ model: "gpt-stub", error: "disk full" }),
      ),
    );
  });
});
