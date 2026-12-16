/**
 * S1d — runCouncil wiring of the member tier policy: the debate runs on the
 * policy's roster, the decision lands on the council trace (CouncilMemoryRecord
 * `panelTierPolicy`), user pins come from roleModels, the default-roster path
 * is covered too, and the leader keeps its model. Mock layout mirrors
 * council-degraded.test.ts.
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

function buildLLM(panelJson: string) {
  return {
    generate: vi.fn(async (_model: string, system: string) => {
      if (system.includes("assembling a debate panel")) return panelJson;
      if (system.includes("deciding whether a codebase research phase is needed")) return RESEARCH_NEED_JSON;
      return SYNTHESIS_JSON;
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- none"),
    debate: vi.fn().mockResolvedValue({ text: "Position text", toolCalls: [] }),
  };
}

async function runOnce(llm: ReturnType<typeof buildLLM>) {
  const { runCouncil } = await import("../index.js");
  const onCouncilRecord = vi.fn(async (_record: CouncilMemoryRecord) => {});
  const gen = runCouncil(
    "Should we use gRPC internally?",
    "mock-model",
    [],
    undefined,
    llm,
    vi.fn(async () => "save_exit"),
    vi.fn(async () => true),
    async function* () {
      yield { type: "done" };
    },
    { skipClarification: true, suppressPreDebateCards: true, suppressPostDebate: true, onCouncilRecord },
  );
  for (let step = await gen.next(); !step.done; step = await gen.next()) {
    // drain
  }
  expect(onCouncilRecord).toHaveBeenCalledTimes(1);
  const debateModels = new Set(llm.debate.mock.calls.map((c) => c[0] as string));
  return { record: onCouncilRecord.mock.calls[0]![0] as CouncilMemoryRecord, debateModels };
}

describe("S1d — council trace records the member tier policy", () => {
  beforeEach(() => {
    roleModels = {};
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-fast", position: "" },
    ];
    vi.stubEnv("MUONROI_TASK_AWARE_PANEL", "1");
  });

  it("leader picks a flagship member without a reason → replaced, recorded, leader unchanged", async () => {
    const { record, debateModels } = await runOnce(
      buildLLM(JSON.stringify({ members: [{ model: "mock-flag" }, { model: "mock-bal" }] })),
    );
    expect(record.participants.map((p) => p.model)).not.toContain("mock-flag");
    expect(debateModels.has("mock-flag")).toBe(false);
    expect(record.panelTierPolicy).toEqual({
      source: "leader_selection",
      flagshipMembers: [],
      excludedFlagship: [{ model: "mock-flag", replacedBy: "mock-fast" }],
    });
    expect(record.leaderModel).toBe("mock-leader");
    expect(record.degraded).toEqual([]);
  });

  it("leader-stated flagshipReason → member kept and reason in the trace", async () => {
    const { record } = await runOnce(
      buildLLM(
        JSON.stringify({
          members: [{ model: "mock-flag", flagshipReason: "formal proof needed" }, { model: "mock-bal" }],
        }),
      ),
    );
    expect(record.participants.map((p) => p.model)).toContain("mock-flag");
    expect(record.panelTierPolicy?.flagshipMembers).toEqual([
      { model: "mock-flag", basis: "leader_reason", reason: "formal proof needed" },
    ]);
  });

  it("roleModels pin → flagship member respected", async () => {
    roleModels = { verify: "mock-flag" };
    const { record } = await runOnce(
      buildLLM(JSON.stringify({ members: [{ model: "mock-flag" }, { model: "mock-bal" }] })),
    );
    expect(record.participants.map((p) => p.model)).toContain("mock-flag");
    expect(record.panelTierPolicy?.flagshipMembers).toEqual([{ model: "mock-flag", basis: "user_pin" }]);
  });

  it("panel selection off → the default roster gets the policy (source default_roster)", async () => {
    vi.stubEnv("MUONROI_TASK_AWARE_PANEL", "0");
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-flag", position: "" },
    ];
    const { record } = await runOnce(buildLLM("{}"));
    expect(record.participants.map((p) => p.model)).not.toContain("mock-flag");
    expect(record.panelTierPolicy).toEqual({
      source: "default_roster",
      flagshipMembers: [],
      excludedFlagship: [{ model: "mock-flag", replacedBy: "mock-fast" }],
    });
  });

  it("panel selection degraded → still degraded, default roster still policed", async () => {
    defaultRoster = [
      { role: "implement", model: "mock-bal", position: "" },
      { role: "verify", model: "mock-flag", position: "" },
    ];
    const { record } = await runOnce(buildLLM("no json"));
    expect(record.degraded?.map((d) => d.phase)).toContain("panel_select");
    expect(record.panelTierPolicy?.source).toBe("default_roster");
    expect(record.participants.map((p) => p.model)).not.toContain("mock-flag");
  });

  it("no flagship anywhere → no panelTierPolicy field (record unchanged)", async () => {
    const { record } = await runOnce(
      buildLLM(JSON.stringify({ members: [{ model: "mock-bal" }, { model: "mock-fast" }] })),
    );
    expect(record).not.toHaveProperty("panelTierPolicy");
  });
});
