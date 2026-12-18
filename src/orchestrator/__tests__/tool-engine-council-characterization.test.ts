/**
 * tool-engine-council-characterization.test.ts — pins the CURRENT behaviour of
 * `runWorkflowReviewCouncil` and `runConveneCouncil` before they move out of
 * tool-engine.ts (P1 split, Task 3). Coverage at a590c904 left these paths
 * unexercised: a council record without `degraded` (`?? []`), a council that
 * never set a synthesis (`lastSynthesis ?? ""`), the empty-synthesis log with and
 * without a content hint, a degraded-only record (no cost spread), and the
 * convene fallback without a `reason`. Each test asserts the exact value or log
 * line, and that the fake council was actually driven, so a move that changes any
 * of it fails.
 */

import type { ModelMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CouncilMemoryRecord } from "../../council/types.js";
import type { StreamChunk } from "../../types/index.js";
import type { ProcessMessageObserver } from "../agent-options.js";
import { runConveneCouncil, runWorkflowReviewCouncil } from "../tool-engine.js";

const COST = { usd: 0.97, inputTokens: 1000, cachedInputTokens: 410, outputTokens: 50, byPhase: {} };
const DEGRADED = [{ phase: "panel_select", reason: "insufficient_quota", severity: "degraded" as const }];

interface FakeCouncil {
  /** What the helpers receive as deps. */
  // biome-ignore lint/suspicious/noExplicitAny: structural fake of the two deps the helpers read
  deps: any;
  /** Every (topic, opts) runCouncilV2 was called with. */
  calls: Array<{ topic: string; opts: Record<string, unknown> }>;
  /** Every value setLastSynthesis received, in order. */
  sets: Array<string | null>;
}

/**
 * A council that yields `chunks`, reports `record` (verbatim, NOT defaulted) and,
 * unless `synthesis` is undefined, sets it as the last synthesis. `initial` is the
 * synthesis left over from a previous run.
 */
function fakeCouncil(opts: {
  chunks?: StreamChunk[];
  record?: Partial<CouncilMemoryRecord>;
  synthesis?: string | null;
  initial?: string | null;
}): FakeCouncil {
  let last: string | null = opts.initial ?? null;
  const calls: FakeCouncil["calls"] = [];
  const sets: FakeCouncil["sets"] = [];
  const councilManager = {
    get lastSynthesis() {
      return last;
    },
    setLastSynthesis(v: string | null) {
      sets.push(v);
      last = v;
    },
  };
  const deps = {
    councilManager,
    runCouncilV2: async function* (topic: string, o: Record<string, unknown>) {
      calls.push({ topic, opts: o });
      for (const c of opts.chunks ?? []) yield c;
      if (opts.record) (o.onCouncilRecord as (r: CouncilMemoryRecord) => void)(opts.record as CouncilMemoryRecord);
      if (opts.synthesis !== undefined) councilManager.setLastSynthesis(opts.synthesis);
      yield { type: "done" } as StreamChunk;
    },
  };
  return { deps, calls, sets };
}

async function drain<T>(gen: AsyncGenerator<StreamChunk, T, unknown>) {
  const chunks: StreamChunk[] = [];
  let r = await gen.next();
  while (!r.done) {
    chunks.push(r.value);
    r = await gen.next();
  }
  return { chunks, value: r.value };
}

const userModelMessage: ModelMessage = { role: "user", content: "hi" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runWorkflowReviewCouncil — paths not pinned elsewhere", () => {
  it("drives runCouncilV2 with the workflow-review options and the `/council <topic>` user message", async () => {
    const council = fakeCouncil({ synthesis: "verdict" });
    const councilSignal = new AbortController().signal;
    const out = await runWorkflowReviewCouncil(council.deps, "review this plan", councilSignal, undefined, "CONTRACT");
    expect(out).toBe("verdict");
    expect(council.calls).toHaveLength(1);
    const { topic, opts } = council.calls[0]!;
    expect(topic).toBe("review this plan");
    expect(opts.abortSignal).toBe(councilSignal);
    expect(typeof opts.onCouncilRecord).toBe("function");
    const { onCouncilRecord: _cb, abortSignal: _sig, ...rest } = opts;
    expect(rest).toEqual({
      infrastructure: true,
      skipClarification: true,
      skipPil: true,
      synthesisOutputContract: "CONTRACT",
      languagePolicy: "fixed",
      userModelMessage: { role: "user", content: "/council review this plan" },
      suppressPreDebateCards: true,
      suppressPostDebate: true,
    });
  });

  it("resets a stale synthesis first, so a council that never sets one returns '' and logs the empty synthesis", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // `synthesis: undefined` → the fake never calls setLastSynthesis; only the reset does.
    const council = fakeCouncil({ initial: "STALE from a previous run" });
    const out = await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined);
    expect(council.sets).toEqual([null]);
    expect(council.calls).toHaveLength(1);
    expect(out).toBe("");
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith("[tool-engine] plan-review runDebate returned empty synthesis");
  });

  it("names the last council content chunk (trimmed, last 200 chars) in the empty-synthesis log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const long = `${"a".repeat(100)}${"b".repeat(200)}`;
    const council = fakeCouncil({
      chunks: [
        { type: "content", content: "first hint" } as StreamChunk,
        { type: "content", content: `  ${long}  ` } as StreamChunk,
        { type: "content", content: "   " } as StreamChunk, // blank: does not replace the hint
        { type: "reasoning", content: "not a content chunk" } as StreamChunk, // wrong type: ignored
      ],
      synthesis: "  \n ",
    });
    const out = await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined);
    // A whitespace-only synthesis is returned as-is (no record → plain string).
    expect(out).toBe("  \n ");
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith(
      `[tool-engine] plan-review runDebate returned empty synthesis (last council chunk: ${"b".repeat(200)})`,
    );
  });

  it("does not log when the synthesis is non-empty", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const council = fakeCouncil({ chunks: [{ type: "content", content: "x" } as StreamChunk], synthesis: "ok" });
    expect(await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined)).toBe("ok");
    expect(council.calls).toHaveLength(1);
    expect(err).not.toHaveBeenCalled();
  });

  it("a record without `degraded` but with cost returns synthesis + cost only (no degraded key)", async () => {
    const council = fakeCouncil({ record: { cost: COST }, synthesis: "s" });
    const out = await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined);
    expect(council.calls).toHaveLength(1);
    expect(out).toStrictEqual({ synthesis: "s", cost: COST });
  });

  it("a record without `degraded`, cost or budgetStop stays a plain string", async () => {
    const council = fakeCouncil({ record: {}, synthesis: "s" });
    expect(await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined)).toBe("s");
    expect(council.calls).toHaveLength(1);
  });

  it("a degraded-only record returns synthesis + degraded (no cost or budgetStop key)", async () => {
    const council = fakeCouncil({ record: { degraded: DEGRADED }, synthesis: "s" });
    const out = await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined);
    expect(out).toStrictEqual({ synthesis: "s", degraded: DEGRADED });
  });

  it("a budgetStop-only record returns synthesis + budgetStop", async () => {
    const budgetStop = { atUsd: 2.6, budgetUsd: 2.5, skipped: ["grounding_verify"] };
    const council = fakeCouncil({ record: { budgetStop }, synthesis: "s" });
    const out = await runWorkflowReviewCouncil(council.deps, "t", undefined, undefined);
    expect(out).toStrictEqual({ synthesis: "s", budgetStop });
  });

  it("an already-aborted call signal throws before the council is started", async () => {
    const ctrl = new AbortController();
    ctrl.abort(new Error("caller gone"));
    const council = fakeCouncil({ synthesis: "s" });
    await expect(runWorkflowReviewCouncil(council.deps, "t", undefined, ctrl.signal)).rejects.toThrow("caller gone");
    expect(council.calls).toHaveLength(0);
    expect(council.sets).toEqual([]);
  });
});

describe("runConveneCouncil — paths not pinned elsewhere", () => {
  it("forwards observer / externalTopic / userModelMessage and the agent-convened suppressions", async () => {
    // Only forwarded, never called here: identity is what is asserted.
    const observer = {} as ProcessMessageObserver;
    const council = fakeCouncil({ synthesis: "S." });
    await drain(runConveneCouncil(council.deps, "the topic", { observer, userModelMessage, externalTopic: true }));
    expect(council.calls).toHaveLength(1);
    const { topic, opts } = council.calls[0]!;
    expect(topic).toBe("the topic");
    expect(opts.observer).toBe(observer);
    expect(opts.userModelMessage).toBe(userModelMessage);
    const { onCouncilRecord: _cb, observer: _o, userModelMessage: _u, ...rest } = opts;
    expect(rest).toEqual({
      suppressPreDebateCards: true,
      suppressPostDebate: true,
      skipClarification: true,
      skipPil: true,
      externalTopic: true,
    });
  });

  it("without a reason, the no-synthesis fallback omits the `for:` clause", async () => {
    const council = fakeCouncil({ synthesis: null });
    const { value, chunks } = await drain(
      runConveneCouncil(council.deps, "topic", { userModelMessage, externalTopic: false }),
    );
    expect(council.calls).toHaveLength(1);
    expect(chunks).toEqual([]);
    expect(value).toEqual({
      synthesis: null,
      spliceValue: "[Council could not produce a conclusion. Proceed using your own judgment.]",
    });
  });

  it("a whitespace-only synthesis also falls back, and the raw synthesis is still returned", async () => {
    const council = fakeCouncil({ synthesis: "  \n", record: { cost: COST } });
    const { value } = await drain(
      runConveneCouncil(council.deps, "topic", { userModelMessage, externalTopic: false, reason: "r" }),
    );
    expect(value).toEqual({
      synthesis: "  \n",
      spliceValue: "[Council could not produce a conclusion for: r. Proceed using your own judgment.]",
    });
  });

  it("with no council record, the synthesis is spliced without a cost or DEGRADED line", async () => {
    const council = fakeCouncil({ synthesis: "Plain synthesis." });
    const { value } = await drain(runConveneCouncil(council.deps, "topic", { userModelMessage, externalTopic: false }));
    expect(council.calls).toHaveLength(1);
    expect(value).toEqual({ synthesis: "Plain synthesis.", spliceValue: "Plain synthesis." });
  });
});
