/**
 * FC3 — runCouncil carries the council's spend on its record, the `council_summary`
 * row, the result lines (stats banner + post-debate card) and hands the debate a
 * budget guard that counts from the council's start. Mock layout mirrors
 * council-grounding-verify-trace.test.ts; runDebate is the real one, wrapped so the
 * test can bill calls against the council's stats and read the guard it was given.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import type { CouncilBudgetGuard, CouncilMemoryRecord, CouncilStats, DebateState } from "../types.js";

const logInteraction = vi.fn();
vi.mock("../../storage/index", () => ({
  appendSystemMessage: vi.fn(),
  appendMessages: vi.fn(),
  loadTranscript: vi.fn().mockReturnValue([]),
  logInteraction: (...a: unknown[]) => logInteraction(...a),
}));
vi.mock("../../ee/council-bridge.js", () => ({
  queryExperience: vi.fn().mockResolvedValue({ warnings: [] }),
}));
vi.mock("../../ee/intercept.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ee/intercept.js")>();
  return { ...actual, getDefaultEEClient: () => ({ recall: async () => null }) };
});
vi.mock("../../ee/judge.js", () => ({
  judgeCouncilOutcome: vi.fn().mockResolvedValue({ confidence: 0.8, reason: "test" }),
}));
vi.mock("../../ee/phase-outcome.js", () => ({ recordCouncilOutcome: vi.fn() }));
vi.mock("../../pil/pipeline.js", () => ({
  runPipeline: vi
    .fn()
    .mockResolvedValue({ taskType: "research", domain: "backend", outputStyle: "balanced", grayAreas: [] }),
}));
vi.mock("../leader.js", () => ({
  resolveLeaderModelDetailed: vi.fn().mockResolvedValue({ modelId: "mock-leader", promotedFrom: null }),
  resolveParticipants: vi.fn(async () => [
    { role: "implement", model: "mock-bal", position: "" },
    { role: "verify", model: "mock-fast", position: "" },
  ]),
  buildCouncilCandidatePool: vi.fn().mockResolvedValue([
    { model: "mock-bal", tier: "balanced", provider: "p1", description: "balanced" },
    { model: "mock-fast", tier: "fast", provider: "p2", description: "fast" },
  ]),
  pickCouncilTaskModel: vi.fn((_task: string, leader: string) => leader),
}));
vi.mock("../debate-planner.js", () => ({
  // biome-ignore lint/correctness/useYield: mock returns immediately; consumer drains via .next()
  planDebate: vi.fn().mockImplementation(async function* () {
    return {
      intentSummary: "Test debate intent",
      stances: [
        { name: "Analyst", lens: "Analyze carefully" },
        { name: "Critic", lens: "Challenge assumptions" },
      ],
      outputShape: {
        kind: "evaluation",
        sections: [{ key: "findings", heading: "Findings", prompt: "List key findings", shape: "list" }],
        guardrails: [],
      },
    };
  }),
}));

let seenBudget: CouncilBudgetGuard | undefined;
let afterDebate: ((budget: CouncilBudgetGuard) => void) | undefined;
vi.mock("../debate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../debate.js")>();
  return {
    ...actual,
    runDebate: async function* (...args: Parameters<typeof actual.runDebate>) {
      seenBudget = args[1].budget;
      const state: DebateState = yield* actual.runDebate(...args);
      if (seenBudget) afterDebate?.(seenBudget);
      return state;
    },
  };
});
vi.mock("../context.js", () => ({
  buildCouncilContext: vi.fn().mockReturnValue("mock context"),
  buildProjectSnapshot: vi.fn().mockResolvedValue({ snapshot: "", isEmpty: true }),
}));
vi.mock("../../utils/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/settings.js")>();
  return {
    ...actual,
    isCouncilMultiProviderPreferred: vi.fn().mockReturnValue(false),
    getCouncilExperienceMode: vi.fn().mockReturnValue("off"),
    getRoleModels: vi.fn(() => ({})),
    loadMcpServers: vi.fn().mockReturnValue([]),
    loadUserSettings: vi
      .fn()
      .mockReturnValue({ apiKey: undefined, defaultModel: "mock-model", providers: {}, roleModels: {} }),
  };
});

const SYNTHESIS_JSON = JSON.stringify({ type: "evaluation", summary: "ok", findings: ["ok"] });

/** Every call bills `usd` (50% cached) against the stats the council's LLM owns, as createCouncilLLM does. */
function buildLLM(stats: CouncilStats, usdPerCall: number) {
  const bill = (phase: string) => {
    const cost = (stats.cost ??= { usd: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byPhase: {} });
    cost.usd += usdPerCall;
    cost.inputTokens += 1000;
    cost.cachedInputTokens += 500;
    const b = (cost.byPhase[phase] ??= { usd: 0, calls: 0 });
    b.usd += usdPerCall;
    b.calls += 1;
  };
  return {
    councilStats: stats,
    generate: vi.fn(async (_model: string, system: string) => {
      bill("generate");
      if (system.includes("deciding whether a codebase research phase is needed")) {
        return JSON.stringify({ needsResearch: false, reason: "strategy question" });
      }
      return SYNTHESIS_JSON;
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- none"),
    debate: vi.fn(async () => {
      bill("debate");
      return { text: "Position text", toolCalls: [] };
    }),
  };
}

async function runOnce(opts: { usdPerCall: number; preSpent?: number; suppressPostDebate?: boolean }) {
  const { runCouncil } = await import("../index.js");
  const stats: CouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
  if (opts.preSpent) {
    stats.cost = { usd: opts.preSpent, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byPhase: {} };
  }
  const onCouncilRecord = vi.fn(async (_record: CouncilMemoryRecord) => {});
  const chunks: StreamChunk[] = [];
  const gen = runCouncil(
    "Should we use gRPC internally?",
    "mock-model",
    [],
    "sess-fc3-record",
    buildLLM(stats, opts.usdPerCall),
    vi.fn(async () => "save_exit"),
    vi.fn(async () => true),
    async function* () {
      yield { type: "done" };
    },
    {
      skipClarification: true,
      suppressPreDebateCards: true,
      suppressPostDebate: opts.suppressPostDebate ?? true,
      onCouncilRecord,
      councilStats: stats,
    },
  );
  for (let step = await gen.next(); !step.done; step = await gen.next()) chunks.push(step.value);
  expect(onCouncilRecord).toHaveBeenCalledTimes(1);
  return { record: onCouncilRecord.mock.calls[0]![0] as CouncilMemoryRecord, chunks, stats };
}

const text = (chunks: StreamChunk[]) =>
  chunks
    .map((c) => `${c.content ?? ""}${c.councilQuestion ? `${c.content}\n${c.councilQuestion.context}` : ""}`)
    .join("\n");

describe("FC3 — council record carries the council's spend", () => {
  afterEach(() => {
    seenBudget = undefined;
    afterDebate = undefined;
    logInteraction.mockClear();
    vi.unstubAllEnvs();
  });

  it("writes cost (usd, tokens, byPhase) on the record and the council_summary row, from this council's calls only", async () => {
    // $5 was already on the shared stats before this council started: it must not be attributed to it.
    const { record, stats } = await runOnce({ usdPerCall: 0.1, preSpent: 5 });
    expect(record.cost).toBeDefined();
    const calls = Object.values(record.cost!.byPhase).reduce((n, b) => n + b.calls, 0);
    expect(calls).toBeGreaterThan(0);
    expect(record.cost!.usd).toBeCloseTo(calls * 0.1, 6);
    expect(record.cost!.inputTokens).toBe(calls * 1000);
    // The $5 that predates this council is on the shared stats, not on the record.
    expect(stats.cost!.usd).toBeCloseTo(5 + record.cost!.usd, 6);
    const row = logInteraction.mock.calls.find(
      (c) => (c[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_summary",
    );
    expect((row![2] as { data: { cost?: unknown } }).data.cost).toEqual(record.cost);
    expect(record.budgetStop).toBeUndefined();
  });

  it("shows `Council cost: $X.XX (cache Y%)` in the result stream and the post-debate card", async () => {
    const { chunks } = await runOnce({ usdPerCall: 0.1, suppressPostDebate: false });
    const out = text(chunks);
    const lines = out.match(/Council cost: \$\d+\.\d\d \(cache 50%\)/g) ?? [];
    // Banner + card header + card context.
    expect(lines.length).toBeGreaterThanOrEqual(2);
  });

  it("hands the debate a budget guard counting from the council's start (pre-existing spend ignored)", async () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "1");
    const { record } = await runOnce({ usdPerCall: 0.01, preSpent: 50 });
    expect(seenBudget).toBeDefined();
    expect(seenBudget!.exceeded()).toBe(false);
    expect(record.budgetStop).toBeUndefined();
  });

  it("records budgetStop on the record, names it in the result line, and does not mark the run degraded", async () => {
    // Baseline: the mock harness itself degrades panel_select; a budget stop must add nothing to that.
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "0");
    const baseline = await runOnce({ usdPerCall: 0.1 });
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "0.05");
    afterDebate = (budget) => budget.skip("mid_research");
    const { record, chunks } = await runOnce({ usdPerCall: 0.1 });
    expect(record.budgetStop).toMatchObject({ budgetUsd: 0.05 });
    expect(record.budgetStop!.skipped).toContain("mid_research");
    expect(record.budgetStop!.atUsd).toBeGreaterThan(0.05);
    expect(record.degraded).toEqual(baseline.record.degraded);
    expect(baseline.record.budgetStop).toBeUndefined();
    expect(text(chunks)).toMatch(
      /Council cost: \$[\d.]+ \(cache 50%\) — budget \$0\.05 exceeded at \$[\d.]+; skipped: mid_research/,
    );
  });
});
