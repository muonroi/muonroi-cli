/**
 * F3 — a council whose leader control steps fell back must say so.
 *
 * Council probes 1 and 2 (2026-12-16): the leader's panel_select / evaluate /
 * plan_debate calls all failed, the debate ran on a default roster and generic
 * stances, yet the record said `confidence: { level: "high" }` and nothing on
 * screen said the run was degraded. These tests pin the record field, the
 * confidence cap and the visible DEGRADED line.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CouncilMemoryRecord } from "../types.js";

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
  resolveParticipants: vi.fn().mockResolvedValue([
    { role: "implement", model: "mock-a", position: "" },
    { role: "verify", model: "mock-b", position: "" },
  ]),
  buildCouncilCandidatePool: vi.fn().mockResolvedValue([
    { model: "mock-a", description: "model a" },
    { model: "mock-b", description: "model b" },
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
  summary: "Council found strong evidence in docs/Council.md:42 and the research notes.",
  findings: ["docs/Council.md:42 shows the flow"],
  plan: { steps: [], estimatedComplexity: "trivial", prerequisites: [] },
});
const PANEL_JSON = JSON.stringify({ members: [{ model: "mock-a" }, { model: "mock-b" }] });
const RESEARCH_NEED_JSON = JSON.stringify({ needsResearch: false, reason: "strategy question" });

function buildLLM(opts: { panelSelectError?: Error } = {}) {
  return {
    generate: vi.fn(async (_model: string, system: string) => {
      if (system.includes("assembling a debate panel")) {
        if (opts.panelSelectError) throw opts.panelSelectError;
        return PANEL_JSON;
      }
      if (system.includes("deciding whether a codebase research phase is needed")) return RESEARCH_NEED_JSON;
      return SYNTHESIS_JSON;
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- [docs/Council.md:42] flow"),
    debate: vi.fn().mockResolvedValue({
      text: "Position text [CONFIRMED via docs/Council.md:42]",
      toolCalls: [],
    }),
  };
}

async function runOnce(llm: ReturnType<typeof buildLLM>) {
  const { runCouncil } = await import("../index.js");
  const onCouncilRecord = vi.fn(async (_record: CouncilMemoryRecord) => {});
  const chunks: Array<{ type?: string; content?: string }> = [];
  const gen = runCouncil(
    "Should we use gRPC internally?",
    "mock-model",
    [],
    undefined,
    llm,
    vi.fn(async () => "skip"),
    vi.fn(async () => true),
    async function* () {
      yield { type: "done" };
    },
    { skipClarification: true, suppressPreDebateCards: true, suppressPostDebate: true, onCouncilRecord },
  );
  let step = await gen.next();
  while (!step.done) {
    chunks.push(step.value as { type?: string; content?: string });
    step = await gen.next();
  }
  expect(onCouncilRecord).toHaveBeenCalledTimes(1);
  return { record: onCouncilRecord.mock.calls[0]![0] as CouncilMemoryRecord, chunks };
}

describe("F3 — degraded council record", () => {
  beforeEach(() => {
    vi.stubEnv("MUONROI_TASK_AWARE_PANEL", "1");
  });

  it("records a panel_select entry, caps confidence at low and shows a DEGRADED line", async () => {
    const { record, chunks } = await runOnce(
      buildLLM({ panelSelectError: new Error("insufficient_quota: credit balance exhausted") }),
    );

    expect(record.degraded).toEqual([{ phase: "panel_select", reason: expect.stringContaining("insufficient_quota") }]);
    expect(record.confidence.level).toBe("low");
    const visible = chunks
      .filter((c) => c.type === "content")
      .map((c) => c.content ?? "")
      .join("");
    expect(visible).toContain("DEGRADED: panel_select");

    // The follow-up turn digest of the persisted record shows it too.
    const { buildCouncilContext } = await vi.importActual<typeof import("../context.js")>("../context.js");
    const digest = buildCouncilContext([
      { role: "system", content: `[Council Memory] ${JSON.stringify(record)}` },
    ] as Parameters<typeof buildCouncilContext>[0]);
    expect(digest).toContain("DEGRADED: panel_select");
    expect(digest).toContain("confidence: **low**");
  });

  it("healthy run: degraded is empty and confidence keeps its evidence-density level (golden)", async () => {
    const { record, chunks } = await runOnce(buildLLM());

    expect(record.degraded).toEqual([]);
    const density = record.confidence.evidenceDensity;
    const expected = density >= 0.6 ? "high" : density >= 0.3 ? "medium" : "low";
    expect(record.confidence.level).toBe(expected);
    const visible = chunks
      .filter((c) => c.type === "content")
      .map((c) => c.content ?? "")
      .join("");
    expect(visible).not.toContain("DEGRADED:");
  });

  it("an old record without `degraded` renders no DEGRADED line", async () => {
    const { buildCouncilContext } = await vi.importActual<typeof import("../context.js")>("../context.js");
    const legacy = {
      topic: "t",
      leaderModel: "mock-leader",
      confidence: { level: "high", evidenceDensity: 0.7, rounds: 2 },
      synthesis: "s",
    };
    const digest = buildCouncilContext([
      { role: "system", content: `[Council Memory] ${JSON.stringify(legacy)}` },
    ] as Parameters<typeof buildCouncilContext>[0]);
    expect(digest).toContain("confidence: **high**");
    expect(digest).not.toContain("DEGRADED");
  });
});
