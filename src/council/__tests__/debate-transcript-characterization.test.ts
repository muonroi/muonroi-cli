/**
 * Characterization of the transcript helpers in debate.ts (makeExcerpt,
 * emitCouncilTurnLength, the lock-phrase convergence detector and
 * isFailedTurn) ahead of the council split
 * (docs/superpowers/plans/2026-12-19-council-split.md, Task 9). The helpers are
 * private, so they are driven through the real runDebate with a scripted
 * CouncilLLM (as in debate-fallback.test.ts). Current behaviour, not a spec.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import { runDebate } from "../debate.js";
import type { ClarifiedSpec, CouncilConfig, CouncilLLM, CouncilParticipant, DebateState } from "../types.js";

/** Leader eval that keeps going with nothing unresolved — lets round-1 convergence decide. */
const CONTINUE_CLEAN_EVAL = JSON.stringify({
  allCriteriaMet: true,
  criteriaStatus: [],
  unresolvedPoints: [],
  needsResearch: false,
  shouldContinue: true,
  reason: "keep going",
});

function makeSpec(): ClarifiedSpec {
  return {
    problemStatement: "Decide X vs Y.",
    constraints: [],
    successCriteria: [],
    scope: "",
    rawQA: [],
  } as unknown as ClarifiedSpec;
}

function makeConfig(plannedRounds: number): CouncilConfig {
  return {
    topic: "X vs Y",
    conversationContext: "",
    leaderModelId: "deepseek-leader",
    participants: [
      { role: "architect", model: "deepseek-a", position: "", stance: { name: "architect", lens: "design" } },
      { role: "qa", model: "deepseek-b", position: "", stance: { name: "qa", lens: "risk" } },
    ] as unknown as CouncilParticipant[],
    debatePlan: {
      intentSummary: "Pick one.",
      stances: [
        { name: "architect", lens: "design" },
        { name: "qa", lens: "risk" },
      ],
      outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
      plannedRounds,
    },
    researchSkipOverride: true,
    runId: "run-debate-transcript-char",
  } as unknown as CouncilConfig;
}

function makeLlm(opening: string, turn: (model: string) => string): CouncilLLM {
  return {
    generate: async (_m: string, system: string) =>
      system.includes("evaluating whether") ? CONTINUE_CLEAN_EVAL : opening,
    debate: async (model: string) => ({ text: turn(model), toolCalls: [] }),
    research: async () => "",
  } as unknown as CouncilLLM;
}

async function drainDebate(gen: AsyncGenerator<StreamChunk, DebateState, unknown>) {
  const chunks: StreamChunk[] = [];
  let res = await gen.next();
  while (!res.done) {
    chunks.push(res.value);
    res = await gen.next();
  }
  return { chunks, state: res.value };
}

const text = (chunks: StreamChunk[]) => chunks.map((c) => String((c as { content?: unknown }).content ?? "")).join("");

const runtimeKey = "__muonroiAgentRuntime";
const savedRuntime = (globalThis as Record<string, unknown>)[runtimeKey];
const savedDebugHarness = process.env.MUONROI_DEBUG_HARNESS;

afterEach(() => {
  if (savedRuntime === undefined) delete (globalThis as Record<string, unknown>)[runtimeKey];
  else (globalThis as Record<string, unknown>)[runtimeKey] = savedRuntime;
  if (savedDebugHarness === undefined) delete process.env.MUONROI_DEBUG_HARNESS;
  else process.env.MUONROI_DEBUG_HARNESS = savedDebugHarness;
  vi.restoreAllMocks();
});

describe("lock-phrase convergence", () => {
  it("ends at round 1 when every turn locks and the leader has nothing unresolved", async () => {
    const llm = makeLlm("Opening position.", () => "After careful review I fully agree with the proposed design here.");
    const { chunks, state } = await drainDebate(runDebate(makeSpec(), makeConfig(2), llm));
    expect(text(chunks)).toContain(
      "Convergence detected: round 1 converged early (lock=100%, no unresolved points). Ending debate",
    );
    expect(state.roundCount).toBe(1);
  });

  it("does not count a lock phrase inside a negation window", async () => {
    const llm = makeLlm("Opening position.", () => "Honestly we don't agree with the proposed design as it stands.");
    const { chunks, state } = await drainDebate(runDebate(makeSpec(), makeConfig(2), llm));
    expect(text(chunks)).not.toContain("Convergence detected");
    expect(state.roundCount).toBe(2);
  });
});

describe("isFailedTurn", () => {
  it("renders a turn whose text starts with `[debate failed:` as skipped with the generic reason", async () => {
    const llm = makeLlm("Opening position.", (model) =>
      model === "deepseek-a" ? "[Debate failed: upstream exploded]" : "A normal reply that is long enough.",
    );
    const { chunks } = await drainDebate(runDebate(makeSpec(), makeConfig(1), llm));
    expect(text(chunks)).toContain(
      "**architect** → qa _(skipped: no content produced (provider returned empty after retry))_",
    );
  });
});

describe("makeExcerpt", () => {
  it("archives a long opening as a 400-char excerpt plus an ellipsis, keeping the full length", async () => {
    const long = `  ${"word ".repeat(100).trim()}  `;
    const llm = makeLlm(long, () => "A normal reply that is long enough.");
    const { state } = await drainDebate(runDebate(makeSpec(), makeConfig(1), llm));
    const opening = state.archive?.find((a) => a.round === 0);
    expect(opening?.length).toBe(long.trim().length);
    expect(opening?.excerpt).toBe(`${long.trim().slice(0, 400)}…`);
  });
});

describe("emitCouncilTurnLength", () => {
  it("emits per-turn char/word counts on the agent runtime", async () => {
    const events: Array<Record<string, unknown>> = [];
    (globalThis as Record<string, unknown>)[runtimeKey] = {
      emitEvent: (e: Record<string, unknown>) => events.push(e),
    };
    const llm = makeLlm("one two three", () => "A normal reply that is long enough.");
    await drainDebate(runDebate(makeSpec(), makeConfig(1), llm));
    const opening = events.find((e) => e.kind === "council-turn-length" && e.round === 0);
    expect(opening).toMatchObject({
      t: "event",
      role: "architect",
      charCount: 13,
      wordCount: 3,
      model: "deepseek-a",
      correlationId: "run-debate-transcript-char",
    });
  });

  it("logs a throwing emitter only under MUONROI_DEBUG_HARNESS=1 and keeps the debate going", async () => {
    (globalThis as Record<string, unknown>)[runtimeKey] = {
      emitEvent: (e: { kind?: string }) => {
        if (e.kind === "council-turn-length") throw new Error("emit boom");
      },
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.MUONROI_DEBUG_HARNESS = "1";
    const llm = makeLlm("Opening position.", () => "A normal reply that is long enough.");
    const { state } = await drainDebate(runDebate(makeSpec(), makeConfig(1), llm));
    expect(state.roundCount).toBe(1);
    expect(consoleError).toHaveBeenCalledWith("[council] council-turn-length emit failed: emit boom");

    consoleError.mockClear();
    delete process.env.MUONROI_DEBUG_HARNESS;
    await drainDebate(runDebate(makeSpec(), makeConfig(1), llm));
    expect(consoleError).not.toHaveBeenCalledWith("[council] council-turn-length emit failed: emit boom");
  });
});
