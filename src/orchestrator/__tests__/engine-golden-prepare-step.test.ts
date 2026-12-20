/**
 * Golden records for the top-level `prepareStep` of executeToolEngine
 * (tool-engine-prepare-step.ts) and the request runStreamAttempt sends
 * (tool-engine-attempt.ts): one scenario per prepareStep branch, each on an
 * openai-shaped and a claude-shaped catalog model, driven through a REAL Agent
 * turn (engine-transcript.ts). `payload: true` pins a sha256 of every request
 * the engine sent (prompt incl. cache markers, tool names in order, toolChoice,
 * providerOptions, maxOutputTokens, temperature) plus a readable prompt view,
 * the usage the engine recorded, llm-done and the call ids.
 *
 * The prepareStep / runStreamAttempt split
 * (docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md) must leave
 * the snapshot file byte-identical: the main-turn request is prompt-cache
 * sensitive. The scenarios record TODAY's behaviour, defects included (see the
 * plan's bug list); they are not a specification.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type StreamChunks, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { MODELS } from "../../models/registry.js";
import type { Harness } from "./conversation-alignment-harness.js";
import { pickCatalogModel } from "./conversation-alignment-harness.js";
import { runGolden } from "./engine-transcript.js";

const flags = vi.hoisted(() => ({ forceAskAndCompact: false }));

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));
vi.mock("../../providers/vision-proxy.js", async (original) => ({
  ...(await original<typeof import("../../providers/vision-proxy.js")>()),
  planImageHandlingForTextOnlyModel: async () => ({ strategy: "unavailable", notice: "VISION_UNAVAILABLE_FIXTURE" }),
  proxyVision: async () => {
    throw new Error("[engine-golden-prepare-step] proxyVision must not run in tests: it calls real providers");
  },
}));
// The front-loaded "[ENV] OS=…; the bash tool runs …" line of a non-orchestrator request
// (tool-engine-request.ts A2) is built from process.platform and the resolved shell; its
// length also shifts where the claude-shaped second system message starts. Pin both
// inputs (POSIX bash on Linux) so every OS sends the same bytes.
vi.mock("../../pil/cheap-model-playbook.js", async (original) => {
  const real = await original<typeof import("../../pil/cheap-model-playbook.js")>();
  return { ...real, cheapModelShellLine: () => real.cheapModelShellLine("bash", "linux") };
});
// The consult's headroom line is 60% of a >=128K-token window, which a test turn
// cannot reach; with the flag set the policy runs with no headroom (maxFillRatio 0)
// so its ask-and-compact branch is reachable. Inert otherwise.
vi.mock("../compaction-consult.js", async (original) => {
  const real = await original<typeof import("../compaction-consult.js")>();
  return {
    ...real,
    evaluateCompactionConsult: ((input) =>
      real.evaluateCompactionConsult(
        flags.forceAskAndCompact ? { ...input, maxFillRatio: 0 } : input,
      )) as typeof real.evaluateCompactionConsult,
  };
});

type Shape = "openai" | "claude";

/** Catalog model of the given request shape (never a hardcoded id). */
async function modelFor(shape: Shape): Promise<string> {
  const openai = await pickCatalogModel((row) => row.provider === "openai");
  if (shape === "openai") return openai;
  const claude = MODELS.find((row) => row.provider === "anthropic" && row.supportsClientTools !== false);
  if (!claude) throw new Error("[engine-golden-prepare-step] no anthropic catalog fixture model");
  return claude.id;
}

const read = (id: string, file = "fixture.txt") =>
  toolCallStream({ toolCallId: id, toolName: "read_file", input: { file_path: file } });

const todo = (id: string) =>
  toolCallStream({
    toolCallId: id,
    toolName: "todo_write",
    input: { todos: [{ id: "1", subject: `golden step ${id}`, status: "in_progress" }] },
  });

const compactCall = (id: string, focus?: string) =>
  toolCallStream({ toolCallId: id, toolName: "compact", input: focus ? { focus } : {} });

/** One step that streams `text` and then calls `toolName`. */
function textThenTool(text: string, id: string, toolName: string, input: Record<string, unknown>): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: `t-${id}` },
    { type: "text-delta", id: `t-${id}`, delta: text },
    { type: "text-end", id: `t-${id}` },
    { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) },
    {
      type: "finish",
      finishReason: { unified: "tool-calls" as const, raw: undefined },
      usage: {
        inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
    },
  ] as unknown as StreamChunks;
}

/** Large, low-signal file bodies: elidable by the compactor (no high-value markers). */
function writeBigFiles(h: Harness): undefined {
  for (const name of ["big1.txt", "big2.txt", "big3.txt"]) {
    const line = `${name} alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima`;
    writeFileSync(join(h.env.home, name), `${Array.from({ length: 160 }, (_, i) => `${line} ${i}`).join("\n")}\n`);
  }
  return undefined;
}

/**
 * In-turn B4 compaction on a test-sized history (keep one tool turn). LOW sits below
 * the step-0 request (system + tools + user, ~26K chars), so step 0 is already over
 * it; MID sits above step 0 and below two big reads.
 */
const COMPACTION_KNOBS = { MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST: "1", MUONROI_TOP_LEVEL_COMPACT_TAIL_BUDGET_CHARS: "0" };
const LOW_THRESHOLD = { ...COMPACTION_KNOBS, MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS: "10000" };
const MID_THRESHOLD = { ...COMPACTION_KNOBS, MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS: "34000" };

/** Scenarios whose first request's system + user text is also kept as a readable text snapshot. */
const TEXT_SNAPSHOT = new Set(["1", "10"]);

async function golden(shape: Shape, opts: Omit<Parameters<typeof runGolden>[0], "modelId" | "payload">): Promise<void> {
  const name = expect.getState().currentTestName ?? "";
  const scenario = /> (\d+) /.exec(name)?.[1] ?? "";
  let text = "";
  const run = await runGolden({
    ...opts,
    modelId: await modelFor(shape),
    payload: true,
    dumpName: `${shape}-${scenario}`,
    onPayloadText: (t) => {
      text = t;
    },
  });
  expect(run).toMatchSnapshot();
  // The environment-bearing part of the request as text: on a mismatch this file diff
  // shows exactly what differs (the request sha alone cannot).
  if (TEXT_SNAPSHOT.has(scenario))
    await expect(text).toMatchFileSnapshot(`__snapshots__/engine-golden-prepare-step/${shape}-${scenario}.context.txt`);
}

describe.each<Shape>(["openai", "claude"])("prepareStep golden — %s-shaped request", (shape) => {
  it("1 unchanged step: a non-read-only call, no reminder, no compaction", async () => {
    await golden(shape, { streams: [todo("u1"), textOnlyStream("UNCHANGED_DONE")] });
  }, 60_000);

  it("2 preserve: PRESERVE_FULL_CONTEXT returns the stripped history before compaction", async () => {
    await golden(shape, {
      extraEnv: LOW_THRESHOLD,
      before: writeBigFiles,
      streams: [
        read("p1", "big1.txt"),
        textThenTool("PRESERVE_FULL_CONTEXT", "p2", "read_file", { file_path: "big2.txt" }),
        read("p3", "big3.txt"),
        textOnlyStream("PRESERVE_DONE"),
      ],
    });
  }, 60_000);

  it("3 proactive compact: the compact tool forces a compaction on the next step", async () => {
    await golden(shape, {
      extraEnv: LOW_THRESHOLD,
      before: writeBigFiles,
      streams: [
        read("c1", "big1.txt"),
        read("c2", "big2.txt"),
        compactCall("c3", "keep big2"),
        todo("c4"),
        textOnlyStream("PROACTIVE_DONE"),
      ],
    });
  }, 60_000);

  it("4 proactive compact with nothing to compact", async () => {
    await golden(shape, {
      streams: [compactCall("n1"), todo("n2"), textOnlyStream("NOTHING_DONE")],
    });
  }, 60_000);

  it("5 consult defers, then compacts; hysteresis holds the boundary; compaction note", async () => {
    await golden(shape, {
      extraEnv: MID_THRESHOLD,
      before: writeBigFiles,
      streams: [
        read("d1", "big1.txt"),
        read("d2", "big2.txt"),
        todo("d3"),
        todo("d4"),
        todo("d5"),
        textOnlyStream("CONSULT_DONE"),
      ],
    });
  }, 60_000);

  it("6 consult with no headroom: ask-and-compact", async () => {
    flags.forceAskAndCompact = true;
    try {
      await golden(shape, {
        extraEnv: MID_THRESHOLD,
        before: writeBigFiles,
        streams: [read("a1", "big1.txt"), read("a2", "big2.txt"), todo("a3"), textOnlyStream("ASK_DONE")],
      });
    } finally {
      flags.forceAskAndCompact = false;
    }
  }, 60_000);

  it("7 second turn over the threshold: compact at turn start", async () => {
    await golden(shape, {
      extraEnv: MID_THRESHOLD,
      before: writeBigFiles,
      messages: ["please read big1.txt and big2.txt", "now summarize what you read"],
      streams: [
        read("s1", "big1.txt"),
        read("s2", "big2.txt"),
        textOnlyStream("TURN_ONE_DONE"),
        todo("s3"),
        textOnlyStream("TURN_TWO_DONE"),
      ],
    });
  }, 60_000);

  it("8 pre-compaction warning: over the warning line with nothing to elide", async () => {
    await golden(shape, {
      extraEnv: MID_THRESHOLD,
      before: writeBigFiles,
      streams: [todo("w1"), todo("w2"), textOnlyStream("PREWARN_DONE")],
    });
  }, 60_000);

  it("9 batching reminder: orchestrator text", async () => {
    await golden(shape, {
      streams: [read("b1"), read("b2"), textOnlyStream("BATCH_ORCH_DONE")],
    });
  }, 60_000);

  it("10 batching reminder: worker text", async () => {
    await golden(shape, {
      agentOptions: { executionRole: "worker" },
      streams: [read("w1"), read("w2"), textOnlyStream("BATCH_WORKER_DONE")],
    });
  }, 60_000);

  it("11 scope: cadence reminder, soft warn and ceiling crossing", async () => {
    const steps = Array.from({ length: 13 }, (_, i) => todo(`k${i + 1}`));
    await golden(shape, {
      maxToolRounds: 16,
      message: "please track the work",
      streams: [...steps, textOnlyStream("SCOPE_DONE")],
    });
  }, 60_000);

  it("12 repetition: three steps opening with the same phrase", async () => {
    const say = (id: string) =>
      textThenTool("Still working on it now, checking the list.", id, "todo_write", {
        todos: [{ id: "1", subject: `golden step ${id}`, status: "in_progress" }],
      });
    await golden(shape, {
      streams: [say("r1"), say("r2"), say("r3"), todo("r4"), textOnlyStream("REPEAT_DONE")],
    });
  }, 60_000);
});
