/**
 * S1d fix round 1, I5 — /ideal's product council (loop-driver) maps stances
 * onto `resolveParticipants`' default roster and calls runDebate directly,
 * bypassing runCouncil's panel policy. The member tier policy must run on that
 * roster too: a flagship member is replaced unless pinned, and the decision is
 * recorded on the council audit trail (interaction_logs).
 */
import * as os from "node:os";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModels } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import type { DriverContext } from "../types.js";

let roleModels: Record<string, string> = {};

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

function buildCtx(): DriverContext {
  return {
    runId: "tier-run",
    sessionId: "tier-session",
    flowDir: os.tmpdir(),
    idea: "Build a todo app",
    sessionModelId: getTestModels().balanced,
    // biome-ignore lint/suspicious/noExplicitAny: mock surface
    llm: { generate: vi.fn().mockResolvedValue("{}"), research: vi.fn().mockResolvedValue("findings") } as any,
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

describe("loop-driver — member tier policy on the /ideal product council (I5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roleModels = {};
    (runGatherPhase as ReturnType<typeof vi.fn>).mockResolvedValue(mockProjectCtx);
    (clarifiedSpecFromContext as ReturnType<typeof vi.fn>).mockReturnValue(mockSpec);
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runPreflight as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return true;
    });
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return { spec: mockSpec, exchangeLogs: new Map(), runningSummary: "s", roundCount: 1, active: [] };
    });
  });

  it("a flagship member of the default roster is replaced before the stance mapping, and recorded", async () => {
    await drain(runLoopDriver(buildCtx()));
    const models = debateModels();
    expect(models).not.toContain("mock-flag");
    expect(models).toContain("mock-fast");
    const events = tierEvents();
    expect(events[0]).toMatchObject({
      source: "default_roster",
      excludedFlagship: [{ model: "mock-flag", replacedBy: "mock-fast" }],
    });
  });

  it("a roleModels pin keeps the flagship member", async () => {
    roleModels = { verify: "mock-flag" };
    await drain(runLoopDriver(buildCtx()));
    expect(debateModels()).toContain("mock-flag");
    expect(tierEvents()[0]).toMatchObject({ flagshipMembers: [{ model: "mock-flag", basis: "user_pin" }] });
  });
});
