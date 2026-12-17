/**
 * F6 — the plan-review council's critic/adversarial stance must not run on the
 * model that authored the plan (a model critiquing its own plan is a weaker
 * critic). Pure selection (separateCriticFromAuthor) plus the runCouncil wiring:
 * stance swap inside the panel first (other provider preferred), then a pool
 * replacement under the S1d tier policy, else `criticIsAuthor: true` on the
 * council record. Mock layout mirrors council-panel-tier-trace.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CouncilMemoryRecord } from "../types.js";

let roleModels: Record<string, string> = {};
let defaultRoster: Array<{ role: string; model: string; position: string }> = [];

vi.mock("../../storage/index", () => ({
  appendSystemMessage: vi.fn(),
  appendMessages: vi.fn(),
  loadTranscript: vi.fn().mockReturnValue([]),
  logInteraction: vi.fn(),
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
  runPipeline: vi.fn().mockResolvedValue({
    taskType: "research",
    domain: "backend",
    outputStyle: "balanced",
    grayAreas: [],
  }),
}));
vi.mock("../leader.js", () => ({
  resolveLeaderModelDetailed: vi.fn().mockResolvedValue({ modelId: "mock-leader", promotedFrom: null }),
  resolveParticipants: vi.fn(async () => defaultRoster),
  buildCouncilCandidatePool: vi.fn().mockResolvedValue([
    { model: "mock-flag", tier: "premium", provider: "p1", description: "flagship", inputPrice: 10, outputPrice: 50 },
    { model: "mock-bal", tier: "balanced", provider: "p1", description: "balanced", inputPrice: 2, outputPrice: 10 },
    { model: "mock-fast", tier: "fast", provider: "p2", description: "fast", inputPrice: 0.1, outputPrice: 0.4 },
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
        { name: "Critical Reviewer", lens: "Stress-test claims, surface missing evidence, identify risks." },
      ],
      outputShape: {
        kind: "evaluation",
        sections: [{ key: "findings", heading: "Findings", prompt: "List key findings", shape: "list" }],
        guardrails: [],
      },
    };
  }),
}));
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
    getRoleModels: vi.fn(() => roleModels),
    loadMcpServers: vi.fn().mockReturnValue([]),
    loadUserSettings: vi.fn().mockReturnValue({
      apiKey: undefined,
      defaultModel: "mock-model",
      providers: {},
      roleModels: {},
    }),
  };
});

const SYNTHESIS_JSON = JSON.stringify({
  type: "evaluation",
  summary: "ok",
  findings: ["ok"],
  plan: { steps: [], estimatedComplexity: "trivial", prerequisites: [] },
});
const RESEARCH_NEED_JSON = JSON.stringify({ needsResearch: false, reason: "strategy question" });

function buildLLM() {
  return {
    generate: vi.fn(async (_model: string, system: string) => {
      if (system.includes("deciding whether a codebase research phase is needed")) return RESEARCH_NEED_JSON;
      return SYNTHESIS_JSON;
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- none"),
    debate: vi.fn().mockResolvedValue({ text: "Position text", toolCalls: [] }),
  };
}

async function runOnce(planAuthorModelId: string | undefined) {
  const llm = buildLLM();
  const { runCouncil } = await import("../index.js");
  const onCouncilRecord = vi.fn(async (_record: CouncilMemoryRecord) => {});
  const gen = runCouncil(
    "Review the plan",
    "mock-model",
    [],
    undefined,
    llm,
    vi.fn(async () => "save_exit"),
    vi.fn(async () => true),
    async function* () {
      yield { type: "done" };
    },
    {
      skipClarification: true,
      suppressPreDebateCards: true,
      suppressPostDebate: true,
      onCouncilRecord,
      planAuthorModelId,
    },
  );
  for (let step = await gen.next(); !step.done; step = await gen.next()) {
    // drain
  }
  expect(onCouncilRecord).toHaveBeenCalledTimes(1);
  return onCouncilRecord.mock.calls[0]![0] as CouncilMemoryRecord;
}

const DEFAULT_POOL = [
  { model: "mock-flag", tier: "premium", provider: "p1", description: "flagship", inputPrice: 10, outputPrice: 50 },
  { model: "mock-bal", tier: "balanced", provider: "p1", description: "balanced", inputPrice: 2, outputPrice: 10 },
  { model: "mock-fast", tier: "fast", provider: "p2", description: "fast", inputPrice: 0.1, outputPrice: 0.4 },
];

const criticModel = (r: CouncilMemoryRecord) =>
  r.participants.find((p) => p.stance?.name === "Critical Reviewer")?.model;

describe("F6 — critic stance never runs on the plan author's model when an alternative exists", () => {
  beforeEach(async () => {
    const { buildCouncilCandidatePool } = await import("../leader.js");
    vi.mocked(buildCouncilCandidatePool).mockResolvedValue(DEFAULT_POOL);
    roleModels = {};
    vi.stubEnv("MUONROI_TASK_AWARE_PANEL", "0");
  });

  it("baseline: author is not the critic's model, nothing changes", async () => {
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-fast", position: "" },
    ];
    const record = await runOnce("mock-bal");
    expect(criticModel(record)).toBe("mock-fast");
    expect(record.criticIsAuthor).toBeUndefined();
  });

  it("critic seat holds the author's model, stances swap inside the panel", async () => {
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-fast", position: "" },
    ];
    const record = await runOnce("mock-fast");
    expect(criticModel(record)).toBe("mock-bal");
    expect(record.participants.map((p) => p.model).sort()).toEqual(["mock-bal", "mock-fast"]);
    expect(record.criticIsAuthor).toBeUndefined();
  });

  it("whole panel is the author's model, critic moves to an unused pool model on another provider", async () => {
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-bal", position: "" },
    ];
    const record = await runOnce("mock-bal");
    expect(criticModel(record)).toBe("mock-fast");
    expect(record.criticIsAuthor).toBeUndefined();
  });

  it("no alternative anywhere, assignment kept and criticIsAuthor recorded", async () => {
    const { buildCouncilCandidatePool } = await import("../leader.js");
    vi.mocked(buildCouncilCandidatePool).mockResolvedValue([
      { model: "mock-bal", tier: "balanced", provider: "p1", description: "balanced" },
    ]);
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-bal", position: "" },
    ];
    const record = await runOnce("mock-bal");
    expect(criticModel(record)).toBe("mock-bal");
    expect(record.criticIsAuthor).toBe(true);
  });

  it("a replaced pinned flagship leaves the panel tier trace naming the model that took its seat", async () => {
    roleModels = { implement: "mock-flag", verify: "mock-flag" };
    defaultRoster = [
      { role: "implement", model: "mock-flag", position: "" },
      { role: "verify", model: "mock-flag", position: "" },
    ];
    const record = await runOnce("mock-flag");
    expect(criticModel(record)).toBe("mock-fast");
    expect(record.participants.map((p) => p.model).sort()).toEqual(["mock-fast", "mock-flag"]);
    // The flagship is still seated on the other seat, so it stays a pinned member;
    // the new model is the one the record shows on the participants.
    expect(record.panelTierPolicy?.flagshipMembers.map((m) => m.model)).toContain("mock-flag");
    expect(record.panelTierPolicy?.excludedFlagship).toEqual([]);
  });

  it("no plan author known (ordinary council), untouched", async () => {
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-fast", position: "" },
    ];
    const record = await runOnce(undefined);
    expect(criticModel(record)).toBe("mock-fast");
    expect(record.criticIsAuthor).toBeUndefined();
  });
});

describe("F6 — separateCriticFromAuthor (pure)", () => {
  const critic = { name: "Critical Reviewer", lens: "Stress-test claims." };
  const analyst = { name: "Primary Analyst", lens: "Address the criteria." };

  it("prefers another provider over a sibling when swapping", async () => {
    const { separateCriticFromAuthor } = await import("../critic-author.js");
    const out = separateCriticFromAuthor({
      active: [
        { role: "implement", model: "a1", position: "", stance: critic },
        { role: "verify", model: "a2", position: "", stance: analyst },
        { role: "research", model: "b1", position: "", stance: analyst },
      ] as never,
      authorModelId: "a1",
      pool: [
        { model: "a1", provider: "pa", description: "" },
        { model: "a2", provider: "pa", description: "" },
        { model: "b1", provider: "pb", description: "" },
      ],
      pinned: new Set(),
      isBlocked: () => false,
    });
    expect(out.active.find((p) => p.stance === critic)?.model).toBe("b1");
    expect(out.criticIsAuthor).toBeUndefined();
  });

  it("never picks a premium pool replacement unless the user pinned it", async () => {
    const { separateCriticFromAuthor } = await import("../critic-author.js");
    const base = {
      active: [
        { role: "implement", model: "a1", position: "", stance: critic },
        { role: "verify", model: "a1", position: "", stance: analyst },
      ] as never,
      authorModelId: "a1",
      pool: [
        { model: "a1", provider: "pa", tier: "balanced", description: "" },
        { model: "flag", provider: "pb", tier: "premium", description: "" },
      ],
      isBlocked: () => false,
    };
    const refused = separateCriticFromAuthor({ ...base, pinned: new Set() });
    expect(refused.criticIsAuthor).toBe(true);
    const pinned = separateCriticFromAuthor({ ...base, pinned: new Set(["flag"]) });
    expect(pinned.active.find((p) => p.stance === critic)?.model).toBe("flag");
  });

  it("skips blocked models", async () => {
    const { separateCriticFromAuthor } = await import("../critic-author.js");
    const out = separateCriticFromAuthor({
      active: [
        { role: "implement", model: "a1", position: "", stance: critic },
        { role: "verify", model: "a1", position: "", stance: analyst },
      ] as never,
      authorModelId: "a1",
      pool: [
        { model: "a1", provider: "pa", description: "" },
        { model: "b1", provider: "pb", description: "" },
      ],
      pinned: new Set(),
      isBlocked: (m) => m === "b1",
    });
    expect(out.criticIsAuthor).toBe(true);
  });
});
