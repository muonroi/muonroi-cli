import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModels } from "../../__test-helpers__/catalog-fixtures.js";
import { buildDebateCheckpoint, writeDebateCheckpoint, writeDebateInputs } from "../../council/debate-checkpoint.js";
import { loadCatalog } from "../../models/registry.js";
import type { DriverContext } from "../types.js";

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

import { runDebate } from "../../council/debate.js";
import { runPreflight } from "../../council/preflight.js";
import { logInteraction, recordUsageEvent } from "../../storage/index.js";
import { clarifiedSpecFromContext, runGatherPhase } from "../gather.js";
import { runLoopDriver } from "../loop-driver.js";

beforeAll(async () => {
  await loadCatalog();
});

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
    runId: "audit-run",
    sessionId: "audit-session",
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

async function drain(gen: AsyncGenerator<unknown, unknown, unknown>): Promise<unknown> {
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

describe("loop-driver audit logging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (runGatherPhase as ReturnType<typeof vi.fn>).mockResolvedValue(mockProjectCtx);
    (clarifiedSpecFromContext as ReturnType<typeof vi.fn>).mockReturnValue(mockSpec);
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runPreflight as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return true;
    });
  });

  // Issue #4 follow-up: the runDebate path is the one /ideal actually hits;
  // runCouncil only fires for sprint planning. A council_summary row must
  // land in interaction_logs after a successful debate.
  it("writes a council_summary row after runDebate completes", async () => {
    const debateState = {
      spec: mockSpec,
      exchangeLogs: new Map(),
      runningSummary: "We picked Muonroi.BaseTemplate. Multi-tenancy via TenantId filter.",
      roundCount: 2,
      researchFindings: "Source: bb-recipes / multi-tenant pattern",
      active: [
        { role: "research", model: "deepseek", position: "Use BB modular monolith template" },
        { role: "implement", model: "deepseek", position: "Wire shadcn + harness-react" },
      ],
    };
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return debateState;
    });

    await drain(runLoopDriver(buildCtx()));

    const calls = (logInteraction as ReturnType<typeof vi.fn>).mock.calls;
    const summary = calls.find(
      (args) =>
        args[1] === "council" && (args[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_summary",
    );
    expect(summary).toBeDefined();
    expect(summary![0]).toBe("audit-session");

    const data = (summary![2] as { data: Record<string, unknown> }).data;
    expect(data.topic).toBe("Build a todo app");
    expect(data.roundCount).toBe(2);
    expect(data.participantCount).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(data.stances)).toBe(true);
    expect(data.summaryExcerpt).toContain("Muonroi.BaseTemplate");
    expect((data.summaryExcerpt as string).length).toBeLessThanOrEqual(1500);
    expect(data.researchFindingsExcerpt).toContain("multi-tenant");
  });

  // T-obs (R1 fix round 1, M7): the loop's council_summary row carries the
  // debate's grounding-verify check, and omits the field when it did not run.
  it("copies DebateState.groundingVerify onto the council_summary row", async () => {
    const groundingVerify = {
      ranAtRound: "post" as const,
      modelId: "deepseek",
      outcome: "ok" as const,
      verified: 2,
      droppedCount: 1,
      webCount: 0,
      dropReasons: { "file not found under the council cwd": 1 },
      examples: ["src/missing.ts:4 — file not found under the council cwd"],
    };
    const base = {
      spec: mockSpec,
      exchangeLogs: new Map(),
      runningSummary: "summary",
      roundCount: 1,
      active: [
        { role: "research", model: "deepseek", position: "a" },
        { role: "implement", model: "deepseek", position: "b" },
      ],
    };
    const summaryData = async (state: Record<string, unknown>) => {
      (logInteraction as ReturnType<typeof vi.fn>).mockClear();
      // biome-ignore lint/correctness/useYield: mock generator returns immediately
      (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
        return state;
      });
      await drain(runLoopDriver(buildCtx()));
      const row = (logInteraction as ReturnType<typeof vi.fn>).mock.calls.find(
        (args) =>
          args[1] === "council" &&
          (args[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_summary",
      );
      expect(row).toBeDefined();
      return (row![2] as { data: Record<string, unknown> }).data;
    };
    expect((await summaryData({ ...base, groundingVerify })).groundingVerify).toEqual(groundingVerify);
    expect("groundingVerify" in (await summaryData(base))).toBe(false);
  });

  // Persist each speaker turn so forensics replay doesn't depend on TUI
  // scrollback (the only copy today — messages/usage_events stay empty
  // for the debate path).
  it("writes a council_message row for each speaker turn", async () => {
    const debateState = {
      spec: mockSpec,
      exchangeLogs: new Map(),
      runningSummary: "summary",
      roundCount: 1,
      researchFindings: "",
      active: [],
    };
    // biome-ignore lint/correctness/useYield: explicit yield via control flow
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      yield {
        type: "council_message",
        councilMessage: {
          kind: "debate",
          speaker: { role: "research", model: "deepseek-flash" },
          partner: { role: "verify" },
          round: 1,
          text: "Researcher position text".repeat(300), // ~7KB to test cap
          attempts: 2,
          toolCalls: [{ name: "tavily_search" }],
        },
      };
      yield {
        type: "council_message",
        councilMessage: {
          kind: "debate",
          speaker: { role: "verify", model: "deepseek-pro" },
          partner: { role: "research" },
          round: 1,
          text: "Cost-Controller response",
          attempts: 1,
          failureReason: null,
        },
      };
      return debateState;
    });

    await drain(runLoopDriver(buildCtx()));

    const calls = (logInteraction as ReturnType<typeof vi.fn>).mock.calls;
    const messageRows = calls.filter(
      (args) =>
        args[1] === "council" && (args[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_message",
    );
    expect(messageRows).toHaveLength(2);

    const first = (messageRows[0]![2] as { data: Record<string, unknown> }).data;
    expect(first.phase).toBe("research");
    expect(first.kind).toBe("debate");
    expect(first.speakerRole).toBe("research");
    expect(first.speakerModel).toBe("deepseek-flash");
    expect(first.partnerRole).toBe("verify");
    expect(first.round).toBe(1);
    expect(first.attempts).toBe(2);
    expect(first.toolCalls).toEqual(["tavily_search"]);
    expect((first.textExcerpt as string).length).toBeLessThanOrEqual(4000);
    expect(first.textLength).toBeGreaterThan(4000);

    const second = (messageRows[1]![2] as { data: Record<string, unknown> }).data;
    expect(second.speakerRole).toBe("verify");
    expect(second.attempts).toBe(1);
  });

  // Without this row, a runDebate exception unwinds silently and the session
  // looks like "research = 0 word" in the DB — exactly the symptom that
  // motivated this audit pass.
  it("writes a council_error row when runDebate throws", async () => {
    const boom = new Error("provider 502 after retry budget");
    // biome-ignore lint/correctness/useYield: throwing generator — no yield needed
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      throw boom;
    });

    await expect(drain(runLoopDriver(buildCtx()))).rejects.toThrow("provider 502");

    const calls = (logInteraction as ReturnType<typeof vi.fn>).mock.calls;
    const errRow = calls.find(
      (args) =>
        args[1] === "council" &&
        (args[2] as { eventSubtype?: string } | undefined)?.eventSubtype === "council_error" &&
        (args[2] as { data?: { stage?: string } } | undefined)?.data?.stage === "debate",
    );
    expect(errRow).toBeDefined();
    expect(errRow![0]).toBe("audit-session");
    const data = (errRow![2] as { data: Record<string, unknown> }).data;
    expect(data.phase).toBe("research");
    expect(data.error).toContain("provider 502");
    expect(typeof data.elapsedMs).toBe("number");
  });

  // Architecture guard: council usage_events recording (source="council") now
  // happens at the single source of truth inside createCouncilLLM
  // (src/council/llm.ts → recordCouncilUsage), NOT via a loop-driver-local
  // wrapper. The driver must therefore hand runDebate the UNWRAPPED ctx.llm —
  // identity, not a wrapper — so /ideal debate calls are recorded exactly once
  // by the real CouncilLLM and never double-counted here. See council-usage.test.ts
  // for the recording behavior itself. Regression this guards: the deleted
  // wrapLLMForUsageTracking wrapper double-recording every debate call.
  it("passes the unwrapped ctx.llm to runDebate (recording is centralized in createCouncilLLM)", async () => {
    const debateState = {
      spec: mockSpec,
      exchangeLogs: new Map(),
      runningSummary: "x",
      roundCount: 1,
      researchFindings: "",
      active: [],
    };
    const ctx = buildCtx();
    let receivedLlm: unknown;

    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* (
      _spec: unknown,
      runOpts: { topic: string; conversationContext: string; leaderModelId: string; participants: unknown[] },
      llm: unknown,
    ) {
      receivedLlm = llm;
      void runOpts;
      return debateState;
    });

    await drain(runLoopDriver(ctx));

    // The driver must forward the exact ctx.llm object — no wrapper indirection.
    expect(receivedLlm).toBe(ctx.llm);
    // And the driver itself must never record usage_events; that is the real
    // CouncilLLM's job now (this mock ctx.llm never fires it).
    expect((recordUsageEvent as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  // runGroundingVerify (the citation-enforcement check that catches a
  // debate hallucinating a nonexistent package/API) is gated on
  // config.runIsolatedTask at src/council/debate.ts:2511-2517. /ideal must
  // forward ctx.runIsolatedTask into the CouncilConfig handed to runDebate,
  // the same way /council already does at src/council/index.ts:1499 — else
  // that check is silently dead on the /ideal path.
  it("forwards ctx.runIsolatedTask into the CouncilConfig passed to runDebate", async () => {
    const debateState = {
      spec: mockSpec,
      exchangeLogs: new Map(),
      runningSummary: "x",
      roundCount: 1,
      researchFindings: "",
      active: [],
    };
    const fixtureRunIsolatedTask = vi.fn(async () => ({ success: true, output: "" }));
    const ctx = buildCtx();
    ctx.runIsolatedTask = fixtureRunIsolatedTask;
    let receivedConfig: { runIsolatedTask?: unknown } | undefined;

    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* (
      _spec: unknown,
      runOpts: { runIsolatedTask?: unknown },
    ) {
      receivedConfig = runOpts;
      return debateState;
    });

    await drain(runLoopDriver(ctx));

    expect(receivedConfig?.runIsolatedTask).toBe(fixtureRunIsolatedTask);
  });

  // R3 — /ideal never told the debate whether the repo was empty, so
  // research-mode.ts:123-125's decideInternetFirst always defaulted the repo
  // side of the conjunction to false (debate.ts:855) and research ran
  // codebase-first even against a truly empty workspace. Forward it, but only
  // from audit.hasProject (content-based), never discovery.hasProject
  // (manifest-list based — blind to stacks like .NET with no MANIFESTS entry).
  describe("repoIsEmpty forwarding into the CouncilConfig passed to runDebate", () => {
    it("greenfield fixture (audit reports no project) -> config.repoIsEmpty === true", async () => {
      const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), "loop-driver-repoempty-"));
      const debateState = {
        spec: mockSpec,
        exchangeLogs: new Map(),
        runningSummary: "x",
        roundCount: 1,
        researchFindings: "",
        active: [],
      };
      const ctx = buildCtx();
      ctx.cwd = emptyDir;
      let receivedConfig: { repoIsEmpty?: boolean } | undefined;

      // biome-ignore lint/correctness/useYield: mock generator returns immediately
      (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* (
        _spec: unknown,
        runOpts: { repoIsEmpty?: boolean },
      ) {
        receivedConfig = runOpts;
        return debateState;
      });

      await drain(runLoopDriver(ctx));

      expect(receivedConfig?.repoIsEmpty).toBe(true);
    });

    it("fixture with source files -> config.repoIsEmpty === false", async () => {
      const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "loop-driver-repohassrc-"));
      await fs.mkdir(path.join(srcDir, "src"), { recursive: true });
      await fs.writeFile(path.join(srcDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
      const debateState = {
        spec: mockSpec,
        exchangeLogs: new Map(),
        runningSummary: "x",
        roundCount: 1,
        researchFindings: "",
        active: [],
      };
      const ctx = buildCtx();
      ctx.cwd = srcDir;
      let receivedConfig: { repoIsEmpty?: boolean } | undefined;

      // biome-ignore lint/correctness/useYield: mock generator returns immediately
      (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* (
        _spec: unknown,
        runOpts: { repoIsEmpty?: boolean },
      ) {
        receivedConfig = runOpts;
        return debateState;
      });

      await drain(runLoopDriver(ctx));

      expect(receivedConfig?.repoIsEmpty).toBe(false);
    });

    // Regression guard: the C-v2 cross-session resume path (loop-driver.ts:260-264)
    // skips the "discover" case entirely, so `audit` is never assigned and stays
    // `undefined`. `repoIsEmpty: !audit?.hasProject` would collapse that to `true`
    // — declaring a real, populated repo "empty" and flipping research
    // internet-first purely because discovery never ran. The safe direction to be
    // wrong in is `undefined` (debate.ts:855 defaults it to false).
    it("resume path where audit never ran -> config.repoIsEmpty is undefined (not true)", async () => {
      const flowDir = await fs.mkdtemp(path.join(os.tmpdir(), "loop-driver-resume-"));
      const resumeRunId = "resume-run";
      const runDir = path.join(flowDir, "runs", resumeRunId);

      const checkpoint = buildDebateCheckpoint({
        problemStatement: mockSpec.problemStatement,
        roundCount: 1,
        maxRounds: 4,
        exchangeLogs: new Map(),
        runningSummary: "prior round summary",
        researchFindings: "",
        active: [],
        archive: [],
        lastCriteriaMet: [],
        bestCriteriaMetCount: 0,
        roundsSinceProgress: 0,
        savedAt: new Date().toISOString(),
      });
      await writeDebateCheckpoint(runDir, checkpoint);
      await writeDebateInputs(runDir, {
        version: 1,
        problemStatement: mockSpec.problemStatement,
        // biome-ignore lint/suspicious/noExplicitAny: mock fixture shape
        clarifiedSpec: mockSpec as any,
        conversationContext: "prior conversation context",
        savedAt: new Date().toISOString(),
      });

      const debateState = {
        spec: mockSpec,
        exchangeLogs: new Map(),
        runningSummary: "x",
        roundCount: 2,
        researchFindings: "",
        active: [],
      };
      const ctx = buildCtx();
      ctx.runId = resumeRunId;
      ctx.flowDir = flowDir;
      // A populated cwd — the resume path must not need it. Confirms the guard
      // isn't accidentally satisfied by "cwd is empty too".
      ctx.cwd = process.cwd();
      let receivedConfig: { repoIsEmpty?: boolean } | undefined;

      // biome-ignore lint/correctness/useYield: mock generator returns immediately
      (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* (
        _spec: unknown,
        runOpts: { repoIsEmpty?: boolean },
      ) {
        receivedConfig = runOpts;
        return debateState;
      });

      await drain(runLoopDriver(ctx));

      expect(receivedConfig?.repoIsEmpty).toBeUndefined();
    });
  });

  // logInteraction throwing must never blow up the driver — audit is best-effort.
  it("survives logInteraction failures (best-effort)", async () => {
    (logInteraction as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("db locked");
    });
    const debateState = {
      spec: mockSpec,
      exchangeLogs: new Map(),
      runningSummary: "x",
      roundCount: 1,
      researchFindings: "",
      active: [],
    };
    // biome-ignore lint/correctness/useYield: mock generator returns immediately
    (runDebate as ReturnType<typeof vi.fn>).mockImplementation(async function* () {
      return debateState;
    });

    const result = (await drain(runLoopDriver(buildCtx()))) as { stage?: string; success?: boolean };
    expect(result.success).toBe(true);
    expect(result.stage).toBe("approved");
  });
});
