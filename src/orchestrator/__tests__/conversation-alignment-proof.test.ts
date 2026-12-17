/**
 * Proof tests for the suspected `messages` / `messageSeqs` misalignment sites
 * (D-list in tool-engine.ts and `deps.setMessages`, see
 * docs/superpowers/specs/2026-12-17-conversation-state-design.md).
 *
 * Each site runs ONE real turn in `beforeAll` (real SQLite, mocked model) and is
 * checked by two tests:
 *  - "reaches the site": evidence that the trigger really fired (a normal test,
 *    so a scenario that silently stops reaching the site turns red);
 *  - the alignment check: `it.fails` where the misalignment was observed on the
 *    current code (proven bug), plain `it` where the site is harmless today (guard).
 *
 * Set ALIGNMENT_PROOF_STRICT=1 to run the `it.fails` checks as plain tests and see
 * the real failure output. When a fix lands, its `it.fails` starts failing: flip it
 * to `it`.
 *
 * Sites not covered here (see the task report for the evidence):
 *  - tool-engine.ts:4526/4563 (convene graft): unreachable from an Agent turn. Both
 *    Agent deps builders pass `startCouncil` (orchestrator.ts:5341, 6546), so
 *    registry.ts:602 always registers the background convene_council; the in-turn
 *    variant (registry.ts:619, the only caller of requestCouncilConvene) never is.
 *  - tool-engine.ts:5398 (DSML intent): needs streamOk=false after a stream that
 *    drained normally. streamOk=false needs `await result.response` to reject, which
 *    the AI SDK does only with zero recorded steps (ai/dist/index.mjs:6749); an
 *    in-stream error part still records a step (5354 fires instead), so does a
 *    model stream with leaked markup and NO finish chunk (the step's finish-step is
 *    enqueued in the model-stream flush, ai/dist/index.mjs:7420/7458), and a thrown
 *    stream error ends the turn in the outer catch.
 */
import { APICallError } from "@ai-sdk/provider";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type StreamChunks, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import {
  createHarness,
  describeArrays,
  expectAligned,
  type Harness,
  interactionEvents,
  internals,
  persistedRows,
  pickCatalogModel,
  type StreamChunk,
} from "./conversation-alignment-harness.js";

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));

// The vision proxy calls real provider HTTP APIs with whatever keys the machine has
// (observed once while writing this file: real 429/400/401 responses from three
// providers). Pin the plan to "unavailable" so the turn takes the strip path
// (message-processor.ts deps.setMessages at ~1604) and fail loudly if a proxy call
// is ever attempted.
vi.mock("../../providers/vision-proxy.js", async (original) => ({
  ...(await original<typeof import("../../providers/vision-proxy.js")>()),
  planImageHandlingForTextOnlyModel: async () => ({ strategy: "unavailable", notice: "VISION_UNAVAILABLE_FIXTURE" }),
  proxyVision: async () => {
    throw new Error("[conversation-alignment-proof] proxyVision must not run in tests: it calls real providers");
  },
}));

/** Proven misalignment on the current code (observed failing, output in the task report). */
const STRICT = process.env.ALIGNMENT_PROOF_STRICT === "1";
const provenBug = STRICT ? it : it.fails;

const read = (id: string) =>
  toolCallStream({ toolCallId: id, toolName: "read_file", input: { file_path: "fixture.txt" } });

/** One step that streams text AND a tool call, so the turn's assistantText is non-empty. */
function textThenRead(id: string): StreamChunks {
  const call = read(id);
  return [
    call[0]!,
    { type: "text-start", id: "pre" },
    { type: "text-delta", id: "pre", delta: "Reading the fixture first." },
    { type: "text-end", id: "pre" },
    ...call.slice(1),
  ] as StreamChunks;
}

function transientErrorPart(): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "error",
      error: new APICallError({
        message: "Service Unavailable",
        url: "https://provider.invalid/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 503,
        isRetryable: true,
      }),
    },
  ] as unknown as StreamChunks;
}

const stall = (ms: number) => [{ type: "stall", stallMs: ms }] as unknown as StreamChunks;

/** Runs one scenario turn before the site's tests and disposes it after them. */
function scenario(build: () => Promise<{ h: Harness; chunks: StreamChunk[] }>) {
  const state: { h?: Harness; chunks: StreamChunk[] } = { chunks: [] };
  beforeAll(async () => {
    const built = await build();
    state.h = built.h;
    state.chunks = built.chunks;
  }, 90_000);
  afterAll(async () => {
    await state.h?.dispose();
  });
  return state;
}

async function turn(opts: Parameters<typeof createHarness>[0], message = "please read fixture.txt and report") {
  const h = await createHarness(opts);
  try {
    return { h, chunks: await h.run(message) };
  } catch (err) {
    console.error(`[conversation-alignment-proof] scenario turn failed: ${(err as Error)?.message}`);
    await h.dispose();
    throw err;
  }
}

/**
 * The alignment check of a proven bug, pinned to its observed failure mode.
 * `it.fails` passes on ANY throw, so an unrelated error would look like the known
 * bug. Here the check only runs (and throws) when the arrays differ by exactly the
 * observed count of seq-less pushes; any other shape (bug fixed, or a different
 * bug) returns normally, so `it.fails` turns red and forces a look.
 * In ALIGNMENT_PROOF_STRICT mode it always runs, to show the real output.
 */
function expectProvenMisalignment(h: Harness, missingSeqs: number): void {
  const { messages, messageSeqs } = internals(h.agent);
  if (!STRICT && messages.length - messageSeqs.length !== missingSeqs) return;
  expectAligned(h.agent);
}

const retryEvents = (h: Harness) => interactionEvents(h.agent).filter((e) => e.type === "stream_retry");

describe("D-list tool-engine.ts:2143 — pattern-loop warning", () => {
  const s = scenario(() =>
    turn({ streams: [read("a1"), read("a2"), read("a3"), read("a4"), textOnlyStream("PATTERN_DONE")] }),
  );
  it("reaches the site", () => {
    const warning = internals(s.h!.agent).messages.find(
      (m) => typeof m.content === "string" && m.content.startsWith("[System Warning: You have called tool 'read_file'"),
    );
    expect(warning, describeArrays(s.h!.agent)).toBeDefined();
  });
  provenBug("keeps messages and messageSeqs aligned", () => {
    // Observed: 1 message(s) pushed without a seq.
    expectProvenMisalignment(s.h!, 1);
  });
});

describe("D-list tool-engine.ts:4096 — error-part continuation graft", () => {
  const s = scenario(() => turn({ streams: [textThenRead("b1"), transientErrorPart(), textOnlyStream("CONT_DONE")] }));
  it("reaches the site", () => {
    const resumed = retryEvents(s.h!).filter(
      (e) => e.meta.includes("Service Unavailable") && e.meta.includes("resumed from completed steps"),
    );
    expect(resumed, JSON.stringify(interactionEvents(s.h!.agent))).toHaveLength(1);
  });
  provenBug("keeps messages and messageSeqs aligned", () => {
    // Observed: 2 message(s) pushed without a seq.
    expectProvenMisalignment(s.h!, 2);
  });
});

describe("D-list tool-engine.ts:4267 — mid-loop stall continuation graft", () => {
  const s = scenario(() =>
    turn({
      streams: [read("c1"), stall(60_000), textOnlyStream("STALL_DONE")],
      // 10s is the smallest accepted stall timeout (settings.ts getProviderStallTimeoutMs).
      extraEnv: { MUONROI_PROVIDER_STALL_TIMEOUT_MS: "10000" },
    }),
  );
  it("reaches the site", () => {
    const resumed = retryEvents(s.h!).filter((e) => e.meta.includes("no byte on inter-step request"));
    expect(resumed, JSON.stringify(interactionEvents(s.h!.agent))).toHaveLength(1);
  });
  provenBug("keeps messages and messageSeqs aligned", () => {
    // Observed: 2 message(s) pushed without a seq.
    expectProvenMisalignment(s.h!, 2);
  });
});

describe("D-list tool-engine.ts:4590 — SAMR phase-1 graft", () => {
  const s = scenario(async () =>
    turn({
      streams: [read("s1"), textOnlyStream("SAMR_DONE")],
      modelId: await pickCatalogModel((row) => row.tier === "premium"),
      // SAMR is off for the orchestrator role (message-processor.ts stepRouterDecision)
      // and needs both the user setting and the acknowledgement env.
      agentOptions: { executionRole: "worker" },
      userSettings: { stepRouter: { enabled: true, toolExecutionTier: "balanced" } },
      extraEnv: { MUONROI_STEP_ROUTER_ACK: "1" },
    }),
  );
  it("reaches the site (a phase-2 call runs on a different model)", () => {
    const calls = interactionEvents(s.h!.agent).filter((e) => e.type === "call_accounting" && e.model);
    const models = new Set(calls.map((e) => e.model));
    expect(models.size, JSON.stringify(calls.map((e) => e.model))).toBeGreaterThanOrEqual(2);
  });
  it("keeps messages and messageSeqs aligned", () => {
    expectAligned(s.h!.agent);
  });
  // Concern C3: `phase1Response.messages.slice(deps.messages.length)` slices the
  // response-only messages by the history length, so the phase-1 assistant
  // tool-call is never grafted and the step is lost from memory and the DB.
  provenBug("phase-1 tool-call retained in messages and persisted", () => {
    const hasCall = (json: string) => json.includes('"toolCallId":"s1"');
    const inMemory = internals(s.h!.agent).messages.filter((m) => m.role === "assistant" && hasCall(JSON.stringify(m)));
    const persisted = persistedRows(s.h!.agent).filter((r) => r.role === "assistant" && hasCall(r.message_json));
    expect(inMemory, describeArrays(s.h!.agent)).toHaveLength(1);
    expect(persisted, JSON.stringify(persistedRows(s.h!.agent).map((r) => [r.seq, r.role]))).toHaveLength(1);
  });
});

describe("D-list tool-engine.ts:5354 — text-tool re-steer", () => {
  const s = scenario(() =>
    turn({
      streams: [textOnlyStream("<read_file>\n<path>fixture.txt</path>\n</read_file>"), textOnlyStream("RESTEER_DONE")],
    }),
  );
  it("reaches the site", () => {
    expect(interactionEvents(s.h!.agent).filter((e) => e.type === "text_tool_resteer")).toHaveLength(1);
  });
  provenBug("keeps messages and messageSeqs aligned", () => {
    // Observed: 1 message(s) pushed without a seq.
    expectProvenMisalignment(s.h!, 1);
  });
});

describe("deps.setMessages (orchestrator.ts:6477) — vision-unavailable strip rewrites image history", () => {
  let originals: Array<{ role: string }> = [];
  const s = scenario(async () => {
    const visionModel = await pickCatalogModel((row) => row.supportsVision === true);
    const textModel = await pickCatalogModel((row) => row.supportsVision === false);
    const h = await createHarness({
      streams: [textOnlyStream("SAW_IMAGE"), textOnlyStream("TEXT_ONLY_ANSWER")],
      modelId: visionModel,
    });
    try {
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      await h.run("describe this image", [{ path: "pixel.png", mediaType: "image/png", base64: png }]);
      originals = JSON.parse(JSON.stringify(internals(h.agent).messages));
      h.agent.setModel(textModel);
      return { h, chunks: await h.run("and now summarise") };
    } catch (err) {
      console.error(`[conversation-alignment-proof] vision scenario failed: ${(err as Error)?.message}`);
      await h.dispose();
      throw err;
    }
  });
  it("reaches the site", () => {
    const notices = s.chunks.filter(
      (c) => c.type === "content" && c.content?.startsWith("[Vision: cannot analyze images"),
    );
    expect(notices).toHaveLength(1);
    const first = internals(s.h!.agent).messages[0]!;
    expect(JSON.stringify(first.content)).toContain("VISION_UNAVAILABLE_FIXTURE");
  });
  it("keeps the arrays index-aligned (same length; each seq names a row of the same role, in order)", () => {
    const { messages, messageSeqs } = internals(s.h!.agent);
    expect(messageSeqs.length).toBe(messages.length);
    const rows = new Map(persistedRows(s.h!.agent).map((r) => [r.seq, r]));
    const seen: number[] = [];
    messageSeqs.forEach((seq, i) => {
      if (seq === null) return;
      seen.push(seq);
      expect(rows.get(seq)?.role, `seq ${seq} at index ${i}`).toBe(messages[i]!.role);
    });
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });
  // Design decision (ruling R6, still to be confirmed in the migration): the seq
  // identifies the PERSISTED ORIGINAL. The in-memory rewrite is model-facing only,
  // so the row keeps the pre-rewrite message and the seq stays on its index.
  it("R6 (pending design decision): seqs stay per-index and each row keeps the persisted original", () => {
    const { messages, messageSeqs } = internals(s.h!.agent);
    const rows = new Map(persistedRows(s.h!.agent).map((r) => [r.seq, r]));
    expect(originals.length).toBe(2);
    originals.forEach((original, i) => {
      const seq = messageSeqs[i];
      expect(seq, `index ${i} keeps its seq`).toEqual(expect.any(Number));
      expect(JSON.parse(rows.get(seq!)!.message_json), `row ${seq} is the original`).toEqual(original);
      expect(JSON.stringify(messages[i]), `index ${i} is the rewritten view`).not.toBe(JSON.stringify(original));
    });
  });
});
