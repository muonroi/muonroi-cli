/**
 * FC3 — /ideal's product council (loop-driver) calls runDebate directly, so its
 * `council_summary` row must carry the debate's spend and budget stop itself, and
 * the debate must get a budget guard that counts from the debate's start (the
 * product loop's stats object is shared by every council of the run).
 */
import * as os from "node:os";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModels } from "../../__test-helpers__/catalog-fixtures.js";
import type { CouncilBudgetGuard, CouncilStats } from "../../council/types.js";
import { loadCatalog } from "../../models/registry.js";
import type { DriverContext } from "../types.js";

const roleModels: Record<string, string> = {};

vi.mock("../gather.js", () => ({
  runGatherPhase: vi.fn(),
  clarifiedSpecFromContext: vi.fn(),
}));
vi.mock("../../council/debate.js", () => ({
  runDebate: vi.fn(),
}));
vi.mock("../../council/preflight.js", () => ({
  runPreflight: vi.fn(),
}));
vi.mock("../../flow/artifact-io.js", () => ({
  readArtifact: vi.fn().mockResolvedValue(null),
  writeArtifact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../storage/index.js", () => ({
  logInteraction: vi.fn(),
  recordUsageEvent: vi.fn(),
}));
vi.mock("../../council/leader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../council/leader.js")>();
  return {
    ...actual,
    resolveLeaderModelDetailed: vi.fn().mockResolvedValue({ modelId: "mock-leader", promotedFrom: null }),
    resolveParticipants: vi.fn().mockResolvedValue([
      { role: "implement", model: "mock-bal" },
      { role: "verify", model: "mock-flag" },
    ]),
    buildCouncilCandidatePool: vi.fn().mockResolvedValue([
      { model: "mock-bal", tier: "balanced", provider: "p1", description: "" },
      { model: "mock-flag", tier: "premium", provider: "p2", description: "" },
      { model: "mock-fast", tier: "fast", provider: "p2", description: "" },
    ]),
  };
});
vi.mock("../../utils/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/settings.js")>();
  return { ...actual, getRoleModels: vi.fn(() => roleModels) };
});

import { runDebate } from "../../council/debate.js";
import { runPreflight } from "../../council/preflight.js";
import { logInteraction } from "../../storage/index.js";
import { clarifiedSpecFromContext, runGatherPhase } from "../gather.js";
import { runLoopDriver } from "../loop-driver.js";

beforeAll(async () => {
  await loadCatalog();
});

// Same gather fixtures as loop-driver-audit.test.ts (a fully answered interview
// so the FSM reaches the research/debate state).
const mockSpec = {
  problemStatement: "Test Idea",
  constraints: [],
  successCriteria: [],
  scope: "",
  rawQA: [
    { id: "persona", question: "q1", answer: "a1" },
    { id: "core-features", question: "q2", answer: "a2" },
    { id: "non-functional", question: "q3", answer: "a3" },
    { id: "tech-constraints", question: "q4", answer: "a4" },
    { id: "success-metric", question: "q5", answer: "a5" },
    { id: "cost-tolerance", question: "q6", answer: "a6" },
  ],
  resolved: {
    persona: "answered",
    "core-features": "answered",
    "non-functional": "answered",
    "tech-constraints": "answered",
    "success-metric": "answered",
    "cost-tolerance": "answered",
  },
};

const mockProjectCtx = {
  version: 1,
  schemaName: "project-context",
  generatedAt: "",
  idea: "Test Idea",
  detection: {},
  context: {},
  recommendations: { byField: {}, constraints: { fePolicy: "headless-ui-only", feEnforced: false } },
  userOverrides: [],
};

const sharedStats: CouncilStats = { calls: 0, startMs: 0, phases: [] };

function buildCtx(): DriverContext {
  return {
    runId: "tier-run",
    sessionId: "tier-session",
    flowDir: os.tmpdir(),
    idea: "Build a todo app",
    sessionModelId: getTestModels().balanced,
    // biome-ignore lint/suspicious/noExplicitAny: mock surface
    llm: {
      generate: vi.fn().mockResolvedValue("{}"),
      research: vi.fn().mockResolvedValue("findings"),
      councilStats: sharedStats,
    } as any,
    flags: { maxCost: 100, maxSprints: 5, doneThreshold: 0.8 },
    respondToQuestion: vi.fn().mockResolvedValue("Mock answer"),
    respondToPreflight: vi.fn().mockResolvedValue(true),
  };
}

async function drain(gen: AsyncGenerator<unknown, unknown, unknown>): Promise<void> {
  let step = await gen.next();
  while (!step.done) step = await gen.next();
}

function debateModels(): string[] {
  const call = (runDebate as ReturnType<typeof vi.fn>).mock.calls[0];
  expect(call).toBeDefined();
  return (call![1] as { participants: Array<{ model: string }> }).participants.map((p) => p.model);
}

function tierEvents(): Array<Record<string, unknown>> {
  return (logInteraction as ReturnType<typeof vi.fn>).mock.calls
    .filter((args) => (args[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_panel_tier")
    .map((args) => (args[2] as { data: Record<string, unknown> }).data);
}

function summaryRows(): Array<Record<string, unknown>> {
  return (logInteraction as ReturnType<typeof vi.fn>).mock.calls
    .filter((args) => (args[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_summary")
    .map((args) => (args[2] as { data: Record<string, unknown> }).data);
}

describe("loop-driver — the /ideal product council reports its own spend (FC3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedStats.cost = { usd: 40, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byPhase: {} };
    (runGatherPhase as ReturnType<typeof vi.fn>).mockResolvedValue(mockProjectCtx);
    (clarifiedSpecFromContext as ReturnType<typeof vi.fn>).mockReturnValue(mockSpec);
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runPreflight as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return true;
    });
  });

  it("council_summary carries cost for THIS debate only, and the guard it gave the debate counts from its start", async () => {
    let guard: CouncilBudgetGuard | undefined;
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* (
      _s: unknown,
      config: { budget?: CouncilBudgetGuard },
    ) {
      guard = config.budget;
      const cost = sharedStats.cost!;
      cost.usd += 3;
      cost.inputTokens += 1000;
      cost.cachedInputTokens += 250;
      cost.byPhase.debate = { usd: 3, calls: 2 };
      // $40 predates the debate; only the $3 it billed can pass a $2 budget.
      if (guard?.exceeded()) guard.skip("mid_research");
      return { spec: mockSpec, exchangeLogs: new Map(), runningSummary: "s", roundCount: 1, active: [] };
    });
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "2");
    await drain(runLoopDriver(buildCtx()));
    expect(guard).toBeDefined();
    const row = summaryRows()[0]!;
    expect(row.cost).toMatchObject({ usd: 3, inputTokens: 1000, cachedInputTokens: 250 });
    expect(row.budgetStop).toMatchObject({ budgetUsd: 2, skipped: ["mid_research"] });
  });

  it("no budgetStop key when nothing was skipped", async () => {
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      sharedStats.cost!.usd += 0.5;
      return { spec: mockSpec, exchangeLogs: new Map(), runningSummary: "s", roundCount: 1, active: [] };
    });
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "2");
    await drain(runLoopDriver(buildCtx()));
    const row = summaryRows()[0]!;
    expect(row.cost).toMatchObject({ usd: 0.5 });
    expect("budgetStop" in row).toBe(false);
  });
});
