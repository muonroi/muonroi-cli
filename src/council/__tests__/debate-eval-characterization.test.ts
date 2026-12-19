/**
 * Characterization of the leader-evaluation helpers in debate.ts
 * (evaluateResearchNeed, evaluateDebate, extractEvalJson, criteria alignment,
 * buildPriorVerdicts) ahead of the council split
 * (docs/superpowers/plans/2026-12-19-council-split.md, Task 8). evaluateDebate
 * is private, so it is driven through the real runDebate with a scripted
 * CouncilLLM. Current behaviour, not a spec.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const priced = vi.hoisted(() => new Set<string>());
vi.mock("../../models/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../models/registry.js")>();
  return {
    ...actual,
    getModelInfo: (id: string) =>
      priced.has(id) ? { id, provider: "deepseek", inputPrice: 1, outputPrice: 2 } : actual.getModelInfo(id),
  };
});

import type { StreamChunk } from "../../types/index.js";
import { alignCriteriaMet, buildPriorVerdicts, evaluateResearchNeed, extractEvalJson, runDebate } from "../debate.js";
import { LEADER_LEDGER_ROLE } from "../panel-ledger.js";
import type {
  ClarifiedSpec,
  CouncilConfig,
  CouncilDegradedStep,
  CouncilLLM,
  CouncilParticipant,
  DebateState,
} from "../types.js";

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
    runId: "run-debate-eval-char",
  } as unknown as CouncilConfig;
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

async function drain<R>(gen: AsyncGenerator<StreamChunk, R, unknown>): Promise<R> {
  let res = await gen.next();
  while (!res.done) res = await gen.next();
  return res.value;
}

afterEach(() => {
  priced.clear();
  vi.restoreAllMocks();
});

const evalWith = (extra: Record<string, unknown>) =>
  JSON.stringify({
    allCriteriaMet: true,
    criteriaStatus: [],
    unresolvedPoints: [],
    needsResearch: false,
    shouldContinue: false,
    reason: "done",
    ...extra,
  });

function scriptedLlm(
  evalText: string,
  usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
) {
  return {
    generate: async (_m: string, system: string, _p: string, _max?: number, onUsage?: (u: unknown) => void) => {
      if (system.includes("evaluating whether")) {
        if (usage) onUsage?.(usage);
        return evalText;
      }
      return "An opening statement.";
    },
    debate: async () => ({ text: "A normal reply that is long enough.", toolCalls: [] }),
    research: async () => "",
  } as unknown as CouncilLLM;
}

const doneRound = (chunks: StreamChunk[]) =>
  chunks
    .map((c) => (c as { councilRound?: { state?: string; nextRoundFocus?: string } }).councilRound)
    .find((r) => r?.state === "done");

describe("evaluateDebate (through runDebate)", () => {
  it("trims a string nextRoundFocus and drops a blank one", async () => {
    const trimmed = await drainDebate(
      runDebate(makeSpec(), makeConfig(1), scriptedLlm(evalWith({ nextRoundFocus: "  Close the cache gap  " }))),
    );
    expect(doneRound(trimmed.chunks)?.nextRoundFocus).toBe("Close the cache gap");

    const blank = await drainDebate(
      runDebate(makeSpec(), makeConfig(1), scriptedLlm(evalWith({ nextRoundFocus: "   " }))),
    );
    const r = doneRound(blank.chunks);
    expect(r).toBeDefined();
    expect(r?.nextRoundFocus).toBeUndefined();
  });

  it("bills the leader's evaluation into the panel ledger's leader row", async () => {
    priced.add("deepseek-leader");
    const { state } = await drainDebate(
      runDebate(
        makeSpec(),
        makeConfig(1),
        scriptedLlm(evalWith({}), { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 }),
      ),
    );
    const leader = (state.panelLedger ?? []).find((e) => e.role === LEADER_LEDGER_ROLE);
    expect(leader?.usd).toBe(1);
  });
});

describe("evaluateResearchNeed", () => {
  it("defaults to research and reports a recovered degradation when the leader returns no JSON", async () => {
    const steps: CouncilDegradedStep[] = [];
    const llm = {
      generate: async () => "I think research would help, honestly.",
      debate: async () => ({ text: "", toolCalls: [] }),
      research: async () => "",
    } as unknown as CouncilLLM;
    const out = await drain(
      evaluateResearchNeed(makeSpec(), "deepseek-leader", "ctx", llm, false, (s) => steps.push(s)),
    );
    expect(out).toBe(true);
    expect(steps).toEqual([
      {
        phase: "research_need",
        reason: "leader returned no JSON object (38 chars); defaulting to research",
        severity: "recovered",
      },
    ]);
  });
});

describe("extractEvalJson", () => {
  it("ignores a stray closing brace before the object", () => {
    expect(extractEvalJson('} prose } {"shouldContinue": false}')).toBe('{"shouldContinue": false}');
  });
});

describe("buildPriorVerdicts / alignCriteriaMet", () => {
  it("fills missing evidence with an empty string", () => {
    expect(buildPriorVerdicts(["A", "B"], [true, false], [], ["seen in a.ts"])).toEqual([
      { criterion: "A", met: true, deferred: false, evidence: "seen in a.ts" },
      { criterion: "B", met: false, deferred: false, evidence: "" },
    ]);
  });

  it("treats a status row without a criterion as unmatched in the count-mismatch path", () => {
    expect(alignCriteriaMet(["Cache policy", "Eviction"], [{ met: true }])).toEqual([false, false]);
  });
});
