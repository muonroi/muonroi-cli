/**
 * FC3 — the council cost budget declines OPTIONAL work and nothing else.
 *
 * Once a council's spend passes the budget, runDebate must not start: mid-debate
 * research, the coverage extension round, a leader-requested round extension, the
 * grounding-verify pass. It records what it skipped on `state.budgetStop`. Synthesis
 * is untouched, and a budget stop is NOT a degraded run (F3).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";

interface Row {
  id: string;
  tier?: "fast" | "balanced" | "premium";
  nativeWebResearch?: boolean;
}
const catalog: Row[] = [
  { id: "lead", tier: "premium", nativeWebResearch: true },
  { id: "mid", tier: "balanced", nativeWebResearch: true },
];
vi.mock("../../models/registry.js", () => ({
  getModelInfo: (id: string) => catalog.find((m) => m.id === id),
  getWebResearchModel: (reachable?: ReadonlySet<string>) =>
    catalog.find((m) => m.nativeWebResearch === true && (!reachable || reachable.has(m.id))),
}));
vi.mock("../../mcp/mcp-keychain.js", () => ({ hasTavilyKey: async () => false }));

const { runDebate } = await import("../debate.js");
const { createCouncilBudgetGuard } = await import("../cost.js");

import type {
  ClarifiedSpec,
  CouncilBudgetGuard,
  CouncilConfig,
  CouncilDegradedStep,
  CouncilLLM,
  CouncilParticipant,
  CouncilStats,
  DebateState,
} from "../types.js";

let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "fc3-budget-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "a.ts"), "// a\n");
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

const spec = (successCriteria: string[] = []): ClarifiedSpec =>
  ({ problemStatement: "Decide the caching policy.", constraints: [], successCriteria, scope: "", rawQA: [] }) as never;

function config(overrides: Partial<CouncilConfig> = {}, plannedRounds = 1): CouncilConfig {
  return {
    topic: "caching",
    conversationContext: "",
    leaderModelId: "lead",
    participants: [
      { role: "architect", model: "lead", position: "", stance: { name: "Architect", lens: "design" } },
      { role: "qa", model: "mid", position: "", stance: { name: "Skeptic", lens: "risk" } },
    ] as unknown as CouncilParticipant[],
    debatePlan: {
      intentSummary: "Pick a policy.",
      stances: [
        { name: "Architect", lens: "design" },
        { name: "Skeptic", lens: "risk" },
      ],
      outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
      plannedRounds,
    },
    researchSkipOverride: true,
    runId: "fc3-budget",
    cwd,
    ...overrides,
  } as unknown as CouncilConfig;
}

async function drain(gen: AsyncGenerator<StreamChunk, DebateState, unknown>) {
  const chunks: StreamChunk[] = [];
  let r = await gen.next();
  while (!r.done) {
    chunks.push(r.value);
    r = await gen.next();
  }
  return { chunks, state: r.value };
}

const evalJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    allCriteriaMet: false,
    criteriaStatus: [],
    unresolvedPoints: [],
    needsResearch: false,
    shouldContinue: false,
    reason: "r",
    ...over,
  });

function llmWith(evalFor: (round: number) => string) {
  let evalRound = 0;
  const research = vi.fn(async () => "findings");
  const llm = {
    generate: async (_m: string, system: string) => {
      if (system.includes("evaluating whether")) return evalFor(++evalRound);
      return "Summary bullet.";
    },
    debate: async () => ({ text: "Plain debate turn with no citations.", toolCalls: [] }),
    research,
  } as unknown as CouncilLLM;
  return { llm, research };
}

/** A guard whose `exceeded()` is fixed; `skip` records through the real guard. */
function fixedGuard(exceeded: boolean): CouncilBudgetGuard {
  const real = createCouncilBudgetGuard({ calls: 0, startMs: 0, phases: [] }, 1);
  return { ...real, exceeded: () => exceeded };
}

describe("runDebate budget guard — optional work is declined once the budget is spent", () => {
  it("mid-debate research: runs under budget, skipped over budget", async () => {
    const mk = () => llmWith(() => evalJson({ needsResearch: true, researchQuery: "is X true?" }));
    const under = mk();
    await drain(runDebate(spec(), config({ budget: fixedGuard(false) }), under.llm));
    expect(under.research).toHaveBeenCalledTimes(1);

    const over = mk();
    const { state } = await drain(runDebate(spec(), config({ budget: fixedGuard(true) }), over.llm));
    expect(over.research).not.toHaveBeenCalled();
    expect(state.budgetStop?.skipped).toEqual(["mid_research"]);
  });

  it("coverage extension: granted under budget, skipped over budget", async () => {
    vi.stubEnv("MUONROI_LEADER_CONDUCTOR", "");
    const untouched = () =>
      evalJson({
        criteriaStatus: [
          { criterion: "C0", met: true, evidence: "argued", stances: { Architect: "+", Skeptic: "-" } },
          { criterion: "C1", met: false, evidence: "none", stances: { Architect: null, Skeptic: null } },
        ],
      });
    const under = await drain(
      runDebate(spec(["C0", "C1"]), config({ budget: fixedGuard(false) }), llmWith(untouched).llm),
    );
    expect(under.state.roundCount).toBe(2);

    const over = await drain(
      runDebate(spec(["C0", "C1"]), config({ budget: fixedGuard(true) }), llmWith(untouched).llm),
    );
    expect(over.state.roundCount).toBe(1);
    expect(over.state.budgetStop?.skipped).toContain("coverage_extension");
  });

  it("leader-requested round extension: granted under budget, skipped over budget", async () => {
    vi.stubEnv("MUONROI_LEADER_CONDUCTOR", "");
    const wantsMore = () => evalJson({ shouldContinue: true, extendRounds: 1 });
    const under = await drain(runDebate(spec(), config({ budget: fixedGuard(false) }), llmWith(wantsMore).llm));
    expect(under.state.roundCount).toBeGreaterThan(1);

    const over = await drain(runDebate(spec(), config({ budget: fixedGuard(true) }), llmWith(wantsMore).llm));
    expect(over.state.roundCount).toBe(1);
    expect(over.state.budgetStop?.skipped).toContain("round_extension");
  });

  it("interactive escalation (its only way forward is more rounds): offered under budget, not offered over budget", async () => {
    vi.stubEnv("MUONROI_LEADER_CONDUCTOR", "");
    vi.stubEnv("MUONROI_COUNCIL_ESCALATE", "");
    const stopsUnmet = () =>
      evalJson({
        criteriaStatus: [{ criterion: "C0", met: false, evidence: "open", stances: { Architect: "+", Skeptic: "-" } }],
      });
    const respondToQuestion = vi.fn(async () => "accept");
    await drain(
      runDebate(spec(["C0"]), config({ budget: fixedGuard(false), respondToQuestion }), llmWith(stopsUnmet).llm),
    );
    expect(respondToQuestion).toHaveBeenCalledTimes(1);

    const overAsk = vi.fn(async () => "accept");
    const over = await drain(
      runDebate(
        spec(["C0"]),
        config({ budget: fixedGuard(true), respondToQuestion: overAsk }),
        llmWith(stopsUnmet).llm,
      ),
    );
    expect(overAsk).not.toHaveBeenCalled();
    expect(over.state.budgetStop?.skipped).toContain("escalation_extension");

    // An auto-accepted escalation shows no card and always concludes: nothing to gate, nothing to record.
    const auto = await drain(
      runDebate(
        spec(["C0"]),
        config({ budget: fixedGuard(true), respondToQuestion: overAsk, autoAcceptEscalation: true }),
        llmWith(stopsUnmet).llm,
      ),
    );
    expect(auto.state.budgetStop?.skipped ?? []).not.toContain("escalation_extension");
    expect(auto.state.escalation).toMatchObject({ action: "accept", auto: true });
  });

  it("a council already over budget still runs ALL planned rounds and skips only optional work", async () => {
    vi.stubEnv("MUONROI_LEADER_CONDUCTOR", "");
    // The leader asks for more every round; the plan is 3 rounds (the `decision` kind ceiling).
    const wantsMore = () => evalJson({ shouldContinue: true, extendRounds: 1 });
    const { state, chunks } = await drain(
      runDebate(spec(), config({ budget: fixedGuard(true) }, 3), llmWith(wantsMore).llm),
    );
    expect(state.roundCount).toBe(3);
    expect(state.budgetStop?.skipped ?? []).not.toContain("extra_round");
    expect(
      chunks.filter((c) => c.type === "council_phase" && c.councilPhase?.phaseId?.startsWith("phase:round-")),
    ).not.toHaveLength(0);
  });

  it("per-round item focus: every scoped item gets its round over budget; a granted extension past them does not", async () => {
    vi.stubEnv("MUONROI_LEADER_CONDUCTOR", "");
    const wantsMore = () => evalJson({ shouldContinue: true, extendRounds: 1 });
    const perRoundFocus = [
      { id: "a", text: "Argue item A" },
      { id: "b", text: "Argue item B" },
    ];
    // plannedRounds is 1, but the item list makes the effective plan 2 rounds.
    const over = await drain(
      runDebate(spec(), config({ budget: fixedGuard(true), perRoundFocus } as never, 1), llmWith(wantsMore).llm),
    );
    expect(over.state.roundCount).toBe(2);
    expect(over.state.budgetStop?.skipped).toContain("round_extension");
    expect(over.state.budgetStop?.skipped).not.toContain("extra_round");

    // Control: under budget the leader's extension goes through.
    const under = await drain(
      runDebate(spec(), config({ budget: fixedGuard(false), perRoundFocus } as never, 1), llmWith(wantsMore).llm),
    );
    expect(under.state.roundCount).toBeGreaterThan(2);
  });

  it("grounding-verify: skipped over budget, the isolated task is never started", async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: "## Grounding Check\n- x [UNVERIFIED]" }));
    const { llm } = llmWith(() => evalJson());
    const { state } = await drain(runDebate(spec(), config({ runIsolatedTask, budget: fixedGuard(true) }), llm));
    expect(runIsolatedTask).not.toHaveBeenCalled();
    expect(state.groundingVerify).toBeUndefined();
    expect(state.budgetStop?.skipped).toContain("grounding_verify");

    const control = vi.fn(async () => ({ success: true, output: "## Grounding Check\n- x [UNVERIFIED]" }));
    await drain(
      runDebate(spec(), config({ runIsolatedTask: control, budget: fixedGuard(false) }), llmWith(() => evalJson()).llm),
    );
    expect(control).toHaveBeenCalledTimes(1);
  });

  it("a budget stop is not degraded, and synthesis inputs are intact", async () => {
    const degraded: CouncilDegradedStep[] = [];
    const { llm } = llmWith(() => evalJson({ needsResearch: true, researchQuery: "q" }));
    const { state } = await drain(
      runDebate(spec(), config({ budget: fixedGuard(true), onDegraded: (s) => degraded.push(s) }), llm),
    );
    expect(state.budgetStop).toBeDefined();
    expect(degraded).toEqual([]);
    expect(state.active.length).toBe(2);
    expect(state.roundCount).toBe(1);
  });

  it("nothing skipped → no budgetStop, even when spend is over budget", async () => {
    const { llm } = llmWith(() => evalJson());
    const { state } = await drain(runDebate(spec(), config({ budget: fixedGuard(true) }), llm));
    expect(state.budgetStop).toBeUndefined();
  });

  it("without config.budget it budgets from llm.councilStats (spend accrued DURING the debate)", async () => {
    const stats: CouncilStats = { calls: 0, startMs: 0, phases: [] };
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "1");
    const research = vi.fn(async () => "findings");
    let evalRound = 0;
    const llm = {
      councilStats: stats,
      generate: async (_m: string, system: string) => {
        if (system.includes("evaluating whether")) {
          evalRound++;
          return evalJson({ needsResearch: true, researchQuery: "q" });
        }
        return "Summary bullet.";
      },
      debate: async () => {
        // Each debate turn bills $3 against the council's stats, as createCouncilLLM does.
        stats.cost = {
          usd: (stats.cost?.usd ?? 0) + 3,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          byPhase: {},
        };
        return { text: "turn", toolCalls: [] };
      },
      research,
    } as unknown as CouncilLLM;
    const { state } = await drain(runDebate(spec(), config(), llm));
    expect(evalRound).toBe(1);
    expect(research).not.toHaveBeenCalled();
    expect(state.budgetStop).toMatchObject({ budgetUsd: 1, skipped: ["mid_research"] });
    expect(state.budgetStop?.atUsd).toBeGreaterThan(1);
  });
});
