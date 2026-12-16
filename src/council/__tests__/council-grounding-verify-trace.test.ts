/**
 * T-obs — runCouncil copies the debate's grounding-verify check onto the council
 * trace (CouncilMemoryRecord `groundingVerify`, saved as `councilTrace` on the
 * job record) and onto the `council_summary` interaction row. Mock layout
 * mirrors council-panel-tier-trace.test.ts; runDebate is the real one, wrapped
 * so the returned state carries a known trace.
 */
import { describe, expect, it, vi } from "vitest";
import type { CouncilGroundingVerifyTrace, CouncilMemoryRecord, DebateState } from "../types.js";

const TRACE: CouncilGroundingVerifyTrace = {
  ranAtRound: 2,
  modelId: "mock-bal",
  outcome: "ok",
  verified: 3,
  droppedCount: 1,
  webCount: 1,
  dropReasons: { "file not found under the council cwd": 1 },
  examples: ["src/missing.ts:9 — file not found under the council cwd"],
};
let traceForRun: CouncilGroundingVerifyTrace | undefined = TRACE;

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
  runPipeline: vi.fn().mockResolvedValue({
    taskType: "research",
    domain: "backend",
    outputStyle: "balanced",
    grayAreas: [],
  }),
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
vi.mock("../debate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../debate.js")>();
  return {
    ...actual,
    runDebate: async function* (...args: Parameters<typeof actual.runDebate>) {
      const state: DebateState = yield* actual.runDebate(...args);
      return { ...state, groundingVerify: traceForRun };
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
    loadUserSettings: vi.fn().mockReturnValue({
      apiKey: undefined,
      defaultModel: "mock-model",
      providers: {},
      roleModels: {},
    }),
  };
});

const SYNTHESIS_JSON = JSON.stringify({ type: "evaluation", summary: "ok", findings: ["ok"] });

function buildLLM() {
  return {
    generate: vi.fn(async (_model: string, system: string) => {
      if (system.includes("deciding whether a codebase research phase is needed")) {
        return JSON.stringify({ needsResearch: false, reason: "strategy question" });
      }
      return SYNTHESIS_JSON;
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- none"),
    debate: vi.fn().mockResolvedValue({ text: "Position text", toolCalls: [] }),
  };
}

async function runOnce(): Promise<CouncilMemoryRecord> {
  const { runCouncil } = await import("../index.js");
  const onCouncilRecord = vi.fn(async (_record: CouncilMemoryRecord) => {});
  const gen = runCouncil(
    "Should we use gRPC internally?",
    "mock-model",
    [],
    "sess-tobs-record",
    buildLLM(),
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
  return onCouncilRecord.mock.calls[0]![0] as CouncilMemoryRecord;
}

describe("T-obs — council trace carries the grounding-verify check", () => {
  it("copies the debate's groundingVerify onto the record and the council_summary row", async () => {
    traceForRun = TRACE;
    logInteraction.mockClear();
    const record = await runOnce();
    expect(record.groundingVerify).toEqual(TRACE);
    const summaryRow = logInteraction.mock.calls.find(
      (c) => (c[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_summary",
    );
    expect(summaryRow).toBeDefined();
    expect((summaryRow![2] as { data: { groundingVerify?: unknown } }).data.groundingVerify).toEqual(TRACE);
  });

  it("leaves the field absent when grounding-verify did not run", async () => {
    traceForRun = undefined;
    const record = await runOnce();
    expect("groundingVerify" in record).toBe(false);
  });
});
