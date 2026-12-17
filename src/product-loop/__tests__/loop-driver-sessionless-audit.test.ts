/**
 * F7 extension — a product-loop run with NO chat session (headless /ideal, detached
 * worker) used to write interaction rows under its product-run id
 * (`logInteraction(ctx.sessionId ?? ctx.runId, ...)`). interaction_logs FK-references
 * sessions(id) and the run id has no row, so every insert failed (logged once, then
 * silent). Those rows now go to the sessionless JSONL sink with the run id.
 * Representative site: loop-driver's council_summary row.
 */
import * as os from "node:os";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModels } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { readReportEvents } from "../../utils/logger.js";
import type { DriverContext } from "../types.js";

vi.mock("../gather.js", () => ({
  runGatherPhase: vi.fn(),
  clarifiedSpecFromContext: vi.fn(),
}));
vi.mock("../../council/debate.js", () => ({ runDebate: vi.fn() }));
vi.mock("../../council/preflight.js", () => ({ runPreflight: vi.fn() }));
vi.mock("../../flow/artifact-io.js", () => ({
  readArtifact: vi.fn().mockResolvedValue(null),
  writeArtifact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../storage/index.js", () => ({
  logInteraction: vi.fn(),
  recordUsageEvent: vi.fn(),
}));

import { runDebate } from "../../council/debate.js";
import { runPreflight } from "../../council/preflight.js";
import { logInteraction } from "../../storage/index.js";
import { clarifiedSpecFromContext, runGatherPhase } from "../gather.js";
import { runLoopDriver } from "../loop-driver.js";

beforeAll(async () => {
  await loadCatalog();
});

const answered = (id: string) => ({ id, question: "q", answer: "a" });
const mockSpec = {
  problemStatement: "Test Idea",
  constraints: [],
  successCriteria: [],
  scope: "",
  rawQA: ["persona", "core-features", "non-functional", "tech-constraints", "success-metric", "cost-tolerance"].map(
    answered,
  ),
  resolved: {
    persona: "answered",
    "core-features": "answered",
    "non-functional": "answered",
    "tech-constraints": "answered",
    "success-metric": "answered",
    "cost-tolerance": "answered",
  },
};

function buildCtx(sessionId?: string): DriverContext {
  return {
    runId: "sessionless-run-1",
    ...(sessionId ? { sessionId } : {}),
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

describe("F7 — product-loop rows without a chat session", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (runGatherPhase as ReturnType<typeof vi.fn>).mockResolvedValue({
      version: 1,
      schemaName: "project-context",
      generatedAt: "",
      idea: "Test Idea",
      detection: {},
      context: {},
      recommendations: { byField: {}, constraints: { fePolicy: "headless-ui-only", feEnforced: false } },
      userOverrides: [],
    });
    (clarifiedSpecFromContext as ReturnType<typeof vi.fn>).mockReturnValue(mockSpec);
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runPreflight as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return true;
    });
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return {
        spec: mockSpec,
        exchangeLogs: new Map(),
        runningSummary: "summary",
        roundCount: 1,
        researchFindings: "",
        active: [],
      };
    });
  });

  it("sessionless: no insert under the run id; the row lands in the JSONL sink with runId", async () => {
    await drain(runLoopDriver(buildCtx()));
    const underRunId = vi.mocked(logInteraction).mock.calls.filter((c) => c[0] === "sessionless-run-1");
    expect(underRunId).toEqual([]);
    const day = new Date().toISOString().slice(0, 10);
    const rows = readReportEvents<{ eventSubtype?: string; runId?: string; data?: { runId?: string } }>(
      "usage",
      "council_interaction",
      day,
    );
    const summary = rows.find((r) => r.eventSubtype === "council_summary" && r.runId === "sessionless-run-1");
    expect(summary).toBeDefined();
  });

  it("with a real chat session the DB row is unchanged", async () => {
    await drain(runLoopDriver(buildCtx("real-session")));
    const rows = vi
      .mocked(logInteraction)
      .mock.calls.filter((c) => c[0] === "real-session" && (c[2] as { eventSubtype?: string }).eventSubtype);
    expect(rows.length).toBeGreaterThan(0);
  });
});
