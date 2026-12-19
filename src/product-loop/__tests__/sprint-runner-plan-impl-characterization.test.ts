/**
 * Characterization of runSprint Steps 2-4c — the branches a scoped coverage run
 * (b0d48e76, `vitest run src/product-loop --coverage`) found unexecuted, pinned BEFORE
 * phase 2 moves them out of sprint-runner.ts (docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 *
 * Collaborators that decide a branch are mocked by module path, so these tests keep
 * applying when the code under test moves to a module importing the same specifier.
 * Assertions describe what runSprint does TODAY.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../council/index.js", () => ({ runCouncil: vi.fn() }));
vi.mock("../../verify/orchestrator.js", () => ({ runVerifyOrchestration: vi.fn() }));
vi.mock("../done-gate.js", () => ({ evaluateDoneGate: vi.fn() }));
vi.mock("../circuit-breakers.js", () => ({
  CB2_oscillation: vi.fn(() => ({ halt: false, delta_t: 0, delta_t_minus_1: 0 })),
  CB3_verifyBlank: vi.fn(() => ({ halt: false })),
}));
vi.mock("../phase-tracker-bridge.js", () => ({ postSprintBoundary: vi.fn(async () => undefined) }));
vi.mock("../role-memory.js", () => ({ appendRoleMemory: vi.fn(async () => undefined) }));
vi.mock("../../providers/runtime.js", () => ({ detectProviderForModel: vi.fn(() => "anthropic") }));
vi.mock("../sprint-self-verify.js", () => ({ runSprintSelfVerify: vi.fn(async () => ({ ran: false })) }));
vi.mock("../verify-floor.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../verify-floor.js")>();
  return {
    ...orig,
    runVerifyFloor: vi.fn(async () => ({
      verdict: "unavailable",
      unavailableReason: "no-commands-discovered",
      checks: [],
      commandsDiscovered: { build: [], test: [] },
      elapsedMs: 1,
      detail: "no commands",
      measuredCoverage: null,
    })),
  };
});
vi.mock("../project-registration-check.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../project-registration-check.js")>();
  return { ...orig, checkProjectRegistration: vi.fn(async () => undefined) };
});
vi.mock("../goal-contradiction-gate.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../goal-contradiction-gate.js")>();
  return {
    ...orig,
    runGoalContradictionGate: vi.fn(async () => ({ fired: false, source: "disabled", detail: "", contradictions: [] })),
    writeGoalGateRecord: vi.fn(async () => true),
  };
});
vi.mock("../item-debate-runner.js", () => ({ runItemDebate: vi.fn() }));
vi.mock("../discovery-persistence.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../discovery-persistence.js")>();
  return { ...orig, readProjectContext: vi.fn(async () => null) };
});
vi.mock("../../verify/pytest-detect.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../verify/pytest-detect.js")>();
  return { ...orig, findPytestTargets: vi.fn(() => []) };
});
vi.mock("../assumption-ledger.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../assumption-ledger.js")>();
  return { ...orig, formatUnverifiedForSprintContext: vi.fn(() => "") };
});
vi.mock("../backlog-store.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../backlog-store.js")>();
  return { ...orig, readBacklog: vi.fn(async () => null) };
});
vi.mock("../typed-artifacts.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../typed-artifacts.js")>();
  return { ...orig, readCriteriaSnapshot: vi.fn(async () => []) };
});
vi.mock("../../council/decisions-lock.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../council/decisions-lock.js")>();
  return { ...orig, readDecisionsLock: vi.fn(async () => null) };
});
vi.mock("../sprint-plan-artifact.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../sprint-plan-artifact.js")>();
  return { ...orig, buildSprintPlanArtifact: vi.fn(orig.buildSprintPlanArtifact) };
});
vi.mock("../plan-adherence-review.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../plan-adherence-review.js")>();
  return { ...orig, runPlanAdherenceReview: vi.fn() };
});
vi.mock("../../flow/run-artifacts.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../flow/run-artifacts.js")>();
  return {
    ...orig,
    readSpecLayoutCheck: vi.fn(orig.readSpecLayoutCheck),
    writeSprintPlanArtifact: vi.fn(orig.writeSprintPlanArtifact),
  };
});

import { readDecisionsLock } from "../../council/decisions-lock.js";
import { runCouncil } from "../../council/index.js";
import {
  readSpecLayoutCheck,
  readSprintAdherence,
  readSprintPlanArtifact,
  writeSprintPlanArtifact,
} from "../../flow/run-artifacts.js";
import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { runVerifyOrchestration } from "../../verify/orchestrator.js";
import { findPytestTargets } from "../../verify/pytest-detect.js";
import { formatUnverifiedForSprintContext } from "../assumption-ledger.js";
import { readBacklog } from "../backlog-store.js";
import { CB3_verifyBlank } from "../circuit-breakers.js";
import { readProjectContext } from "../discovery-persistence.js";
import { evaluateDoneGate } from "../done-gate.js";
import { runItemDebate } from "../item-debate-runner.js";
import { runPlanAdherenceReview } from "../plan-adherence-review.js";
import { buildSprintPlanArtifact, computePlanHash, type SprintPlanArtifact } from "../sprint-plan-artifact.js";
import { runSprint } from "../sprint-runner.js";
import { readCriteriaSnapshot } from "../typed-artifacts.js";
import type { HaltChunk, IterationState, ProductSpec, RoleSlot } from "../types.js";

const RUN_ID = "run-char-plan";
const NO_ROLES = new Map<RoleSlot, { modelId: string; provider: string; tier?: string }>();
const SYNTHESIS = "synthesis text from council";

let flowDir: string;
let projectCwd: string;
let errSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

const ENV_KEYS = [
  "MUONROI_IDEAL_IMPL_MODEL",
  "MUONROI_SPRINT_ISOLATED_IMPL",
  "MUONROI_IDEAL_ADHERENCE_REVIEW",
  "MUONROI_IDEAL_VERIFY_FIX_ROUNDS",
  "MUONROI_IDEAL_GREENFIELD_BUILD_FIRST",
] as const;
const savedEnv: Record<string, string | undefined> = {};

function makeSpec(): ProductSpec {
  return {
    idea: "test idea",
    persona: "users",
    mvp: ["feat1"],
    phase2: [],
    architecture: "arch",
    ioContract: "io",
    folderStructure: "src/",
    sprintEstimate: 1,
    costEstimate: 10,
    createdAt: new Date(),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: runSprint takes the full loop ctx shape
function makeCtx(overrides: Record<string, unknown> = {}): any {
  return {
    runId: RUN_ID,
    sessionId: "sess-char-plan",
    flowDir,
    cwd: projectCwd,
    idea: "test idea",
    sessionModelId: "session-model",
    llm: { generate: vi.fn(async () => "synthesis text"), research: vi.fn(async () => "research") },
    flags: { maxCost: 100, maxSprints: 5, doneThreshold: 0.9 },
    respondToQuestion: vi.fn(),
    respondToPreflight: vi.fn(),
    processMessageFn: vi.fn(async function* () {
      yield { type: "content", content: "implementing..." };
    }),
    ...overrides,
  };
}

async function run(
  // biome-ignore lint/suspicious/noExplicitAny: ctx overrides are loose by design
  opts: { ctx?: any; phaseScope?: { criteria: string[]; scope: string } } = {},
): Promise<{ chunks: StreamChunk[]; result?: IterationState; error?: unknown; text: string }> {
  const gen = runSprint({
    sprintN: 1,
    ctx: opts.ctx ?? makeCtx(),
    productSpec: makeSpec(),
    roleAssignments: NO_ROLES,
    history: [],
    ...(opts.phaseScope ? { phaseScope: opts.phaseScope } : {}),
  });
  const chunks: StreamChunk[] = [];
  const textOf = () => chunks.map((c) => (c.type === "content" ? (c.content ?? "") : "")).join("");
  try {
    while (true) {
      const { value, done } = await gen.next();
      if (done) return { chunks, result: value as IterationState, text: textOf() };
      chunks.push(value);
    }
  } catch (error) {
    return { chunks, error, text: textOf() };
  }
}

/** A yielded chunk (e.g. a phase row) whose serialized form carries every fragment. */
function hasChunkWith(chunks: StreamChunk[], ...fragments: string[]): boolean {
  return chunks.some((c) => {
    const s = JSON.stringify(c);
    return fragments.every((f) => s.includes(f));
  });
}

function loggedTo(spy: ReturnType<typeof vi.spyOn>, fragment: string): boolean {
  return spy.mock.calls.some((args: unknown[]) => args.some((a) => typeof a === "string" && a.includes(fragment)));
}

function planWith(
  tasks: Array<{ id: string; title: string; dependsOn?: string[] }>,
  synthesis = SYNTHESIS,
): SprintPlanArtifact {
  return {
    version: 1,
    sprintN: 1,
    runId: RUN_ID,
    planHash: computePlanHash(synthesis),
    source: "structured",
    outcome: { goal: "", acceptance: [] },
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      doneCriterion: "",
      dependsOn: t.dependsOn ?? [],
      targetFiles: [],
      targetDirs: [],
      status: "pending",
    })),
    notes: [],
  };
}

function councilReturns(text: string): void {
  vi.mocked(runCouncil).mockImplementation(async function* () {
    yield { type: "content", content: "council planning..." };
    return text;
  } as never);
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  // The real fix loop would spend a round on a FAIL; none of these tests are about it.
  process.env.MUONROI_IDEAL_VERIFY_FIX_ROUNDS = "0";
  flowDir = mkdtempSync(join(tmpdir(), "char-plan-flow-"));
  projectCwd = mkdtempSync(join(tmpdir(), "char-plan-cwd-"));
  // Reset, not clear: a test's mockRejectedValue must not leak into the next one.
  vi.resetAllMocks();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.mocked(CB3_verifyBlank).mockReturnValue({ halt: false } as never);
  vi.mocked(evaluateDoneGate).mockResolvedValue({ pass: true, score: 1 } as never);
  vi.mocked(runVerifyOrchestration).mockResolvedValue({
    success: true,
    output: "VERIFY_PASS\n",
    verifyRecipe: { testCommands: ["npm test"], coverage: 80, shellInitCommands: [] },
  } as never);
  councilReturns(SYNTHESIS);
  // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
  vi.mocked(runItemDebate).mockImplementation(async function* () {
    return { enabled: false, triggered: false, stopReason: "disabled", items: [], selected: [] };
  } as never);
  // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
  vi.mocked(runPlanAdherenceReview).mockImplementation(async function* () {
    return { rounds: 1, adherent: true, deviations: [], roundRecords: [], stopReason: "approved" };
  } as never);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  errSpy.mockRestore();
  warnSpy.mockRestore();
  rmSync(flowDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  rmSync(projectCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("Step 2 — the CB-3 halt and its advice", () => {
  beforeEach(() => {
    vi.mocked(CB3_verifyBlank).mockReturnValue({ halt: true, reason: "no_recipe" } as never);
  });

  function haltOf(chunks: StreamChunk[]): HaltChunk | undefined {
    // biome-ignore lint/suspicious/noExplicitAny: halt chunks carry their payload loosely
    return (chunks.find((c) => c.type === "halt") as any)?.haltChunk;
  }

  it("a greenfield probe that throws halts as an existing project would, without planning", async () => {
    vi.mocked(readProjectContext).mockRejectedValue(new Error("context unreadable"));
    const { chunks, result, text } = await run();
    expect(result).toBeUndefined();
    expect(haltOf(chunks)?.reason).toBe("no_recipe");
    expect(text).not.toContain("Greenfield:");
    expect(runCouncil).not.toHaveBeenCalled();
  });

  it("names only a pytest target whose directory holds a declaration manifest", async () => {
    // The evidence only shapes the advice for `no_test_commands` (next-action.ts).
    vi.mocked(CB3_verifyBlank).mockReturnValue({ halt: true, reason: "no_test_commands" } as never);
    mkdirSync(join(projectCwd, "backend"), { recursive: true });
    writeFileSync(join(projectCwd, "backend", "requirements.txt"), "flask\n", "utf8");
    mkdirSync(join(projectCwd, "orphan"), { recursive: true });
    vi.mocked(findPytestTargets).mockReturnValue([
      { dir: "orphan", marker: "orphan/conftest.py", pytestDeclared: false } as never,
      { dir: "backend", marker: "backend/conftest.py", pytestDeclared: false } as never,
    ]);
    const { chunks } = await run();
    const halt = haltOf(chunks);
    expect(halt?.detail).toContain("backend/requirements.txt");
    expect(halt?.detail).not.toContain("orphan");
  });

  it("an evidence probe that throws is logged and the halt still carries generic advice", async () => {
    vi.mocked(findPytestTargets).mockImplementation(() => {
      throw new Error("walk failed");
    });
    const { chunks } = await run();
    expect(haltOf(chunks)?.detail).toBeTruthy();
    expect(loggedTo(errSpy, `could not measure test-runner evidence in ${projectCwd}: walk failed`)).toBe(true);
  });
});

describe("Step 3 — planning context and plan artifact", () => {
  it("unverified assumptions reach the council topic", async () => {
    vi.mocked(formatUnverifiedForSprintContext).mockReturnValue("UNVERIFIED ASSUMPTIONS: x");
    await run();
    expect(vi.mocked(runCouncil).mock.calls[0]?.[0]).toContain("\nUNVERIFIED ASSUMPTIONS: x");
  });

  it("a spec-layout read failure is logged and planning continues", async () => {
    vi.mocked(readSpecLayoutCheck).mockRejectedValueOnce(new Error("layout unreadable"));
    const { result } = await run();
    expect(result).toBeDefined();
    expect(loggedTo(errSpy, `spec-layout-check read failed for run "${RUN_ID}": layout unreadable`)).toBe(true);
  });

  it("an aborted planning council fails the sprint with the abort's own detail", async () => {
    vi.mocked(runCouncil).mockImplementation(async function* (...args: unknown[]) {
      // biome-ignore lint/suspicious/noExplicitAny: councilStats is the options bag's field
      const opts = args[8] as any;
      opts.councilStats.bailReason = { kind: "aborted", detail: "user pressed esc" };
      yield { type: "content", content: "council planning..." };
      return null;
    } as never);
    const { error } = await run();
    expect(String(error)).toContain(
      "Sprint 1 planning council produced no plan — cancelled before synthesis: user pressed esc",
    );
  });

  it("without a host process loop the council gets a no-op one and implementation is skipped", async () => {
    const { text } = await run({ ctx: makeCtx({ processMessageFn: undefined }) });
    const noop = vi.mocked(runCouncil).mock.calls[0]?.[7] as (m: string) => AsyncGenerator<unknown>;
    const drained: unknown[] = [];
    for await (const c of noop("x")) drained.push(c);
    expect(drained).toEqual([]);
    expect(text).toContain("Implementation step skipped (no processMessageFn or empty plan).");
  });

  it("phase success criteria are seeded first and announced", async () => {
    const { text } = await run({ phaseScope: { criteria: ["The API answers health checks"], scope: "P1" } });
    expect(text).toContain("[criteria] Seeded 1 phase success criteria (the done-gate now counts them).");
  });

  it("the artifact's fallbacks come from the active backlog item and this sprint's criteria rows", async () => {
    vi.mocked(readBacklog).mockResolvedValue({
      runId: RUN_ID,
      productSlug: "p",
      derivedFromClarifyId: "x",
      createdAtUtc: "",
      items: [
        { id: "b1", title: "Ship login", description: "OAuth flow", status: "in_sprint", assigned_sprint: "sprint-1" },
      ],
    } as never);
    vi.mocked(readCriteriaSnapshot).mockResolvedValue([
      { id: "crit-a", sprint: 1 },
      { id: "crit-b", sprint: 2 },
    ] as never);
    await run();
    expect(buildSprintPlanArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ backlogFocus: "Ship login — OAuth flow", criteriaFallback: ["crit-a"] }),
    );
  });

  it("failed fallback reads are logged and the artifact is still built without them", async () => {
    vi.mocked(readBacklog).mockRejectedValue(new Error("backlog gone"));
    vi.mocked(readCriteriaSnapshot).mockRejectedValue(new Error("criteria gone"));
    await run();
    expect(
      loggedTo(
        errSpy,
        "backlog read for plan-artifact goal fallback failed for sprint 1 (run run-char-plan): backlog gone",
      ),
    ).toBe(true);
    expect(
      loggedTo(
        errSpy,
        "criteria.json read for plan-artifact acceptance fallback failed for sprint 1 (run run-char-plan): criteria gone",
      ),
    ).toBe(true);
    expect(buildSprintPlanArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ backlogFocus: undefined, criteriaFallback: undefined }),
    );
  });

  it("a plan artifact that cannot be built is logged and the sprint runs without one", async () => {
    vi.mocked(buildSprintPlanArtifact).mockImplementationOnce(() => {
      throw new Error("builder broke");
    });
    const { result } = await run();
    expect(result).toBeDefined();
    expect(
      loggedTo(errSpy, "sprint plan artifact build/persist failed for sprint 1 (run run-char-plan): builder broke"),
    ).toBe(true);
    // No artifact → C5 is skipped outright.
    expect(runItemDebate).not.toHaveBeenCalled();
  });
});

describe("Step 4 — implementation prompt and the isolated path", () => {
  function implPrompt(ctx: { processMessageFn: { mock: { calls: unknown[][] } } }): string {
    return String(ctx.processMessageFn.mock.calls[0]?.[0] ?? "");
  }

  it("locked decisions are prepended to the directive-carrying prompt", async () => {
    vi.mocked(readDecisionsLock).mockResolvedValue("LOCKED: use postgres");
    const ctx = makeCtx();
    const { text } = await run({ ctx });
    expect(text).toContain("[decisions.lock.md] Locked decisions prepended to implementation prompt.");
    const prompt = implPrompt(ctx);
    expect(prompt).toContain("LOCKED: use postgres");
    expect(prompt).toContain(SYNTHESIS);
  });

  it("a lock read failure is logged as a warning and implementation proceeds without it", async () => {
    vi.mocked(readDecisionsLock).mockRejectedValue(new Error("lock unreadable"));
    const ctx = makeCtx();
    await run({ ctx });
    expect(loggedTo(warnSpy, "decisions lock read failed — implementing without it")).toBe(true);
    expect(implPrompt(ctx)).toContain(SYNTHESIS);
  });

  it("plan targets already on disk are listed for continuation", async () => {
    councilReturns("Implement src/feature.ts this sprint");
    mkdirSync(join(projectCwd, "src"), { recursive: true });
    writeFileSync(join(projectCwd, "src", "feature.ts"), "export const f = 1;\n", "utf8");
    const ctx = makeCtx();
    const { text } = await run({ ctx });
    expect(text).toContain(
      "[continuation] 1 plan target file(s) already exist — instructed to continue, not recreate.",
    );
    expect(implPrompt(ctx)).toContain("--- FILES ALREADY PRESENT ON DISK");
    expect(implPrompt(ctx)).toContain("- src/feature.ts");
  });

  it("checklist ordering notes are surfaced", async () => {
    await writeSprintPlanArtifact(flowDir, RUN_ID, planWith([{ id: "t1", title: "Do it", dependsOn: ["ghost"] }]));
    vi.mocked(writeSprintPlanArtifact).mockClear();
    const ctx = makeCtx();
    const { text } = await run({ ctx });
    expect(text).toContain("[task-checklist] 1 sprint task(s) queued for this sprint, in topological order.");
    expect(text).toContain('[task-checklist] 1 ordering note(s): Task t1 depends on "ghost"');
    expect(implPrompt(ctx)).toContain("1. [t1] Do it");
  });

  it("MUONROI_IDEAL_IMPL_MODEL runs the isolated implementation on the override model", async () => {
    process.env.MUONROI_IDEAL_IMPL_MODEL = "override-model";
    process.env.MUONROI_IDEAL_ADHERENCE_REVIEW = "0";
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: "built it" }));
    const { text, result } = await run({ ctx: makeCtx({ runIsolatedTask }) });
    expect(result).toBeDefined();
    expect(text).toContain(
      "[impl-model] Running implementation on override-model (override of session model session-model).",
    );
    expect(text).toContain("\nbuilt it\n");
    // biome-ignore lint/suspicious/noExplicitAny: inspecting the request the mock received
    expect((runIsolatedTask.mock.calls[0] as any)?.[0]).toMatchObject({ modelId: "override-model", agent: "general" });
  });

  it("an isolated child that returns unsuccessfully fails the sprint with its reason", async () => {
    process.env.MUONROI_IDEAL_ADHERENCE_REVIEW = "0";
    const runIsolatedTask = vi.fn(async () => ({ success: false, error: "child crashed" }));
    const { error, chunks } = await run({ ctx: makeCtx({ runIsolatedTask }) });
    expect(String(error)).toContain("child crashed");
    // The stage still closes as an error row, never stuck active.
    expect(hasChunkWith(chunks, "sprint-1-implementation", "child crashed")).toBe(true);
  });
});

describe("Step 4b — the completeness re-check", () => {
  it("a re-check turn that throws is logged, closes as an error row, and the sprint continues", async () => {
    councilReturns("Implement src/missing.ts this sprint");
    let calls = 0;
    const processMessageFn = vi.fn(async function* () {
      calls += 1;
      if (calls === 2) throw new Error("recheck turn died");
      yield { type: "content", content: "implementing..." };
    });
    const { result, chunks } = await run({ ctx: makeCtx({ processMessageFn }) });
    expect(result).toBeDefined();
    expect(processMessageFn).toHaveBeenCalledTimes(2);
    expect(loggedTo(errSpy, "impl completeness re-check failed (sprint 1, run run-char-plan): recheck turn died")).toBe(
      true,
    );
    expect(hasChunkWith(chunks, "sprint-1-impl-recheck", "recheck turn died")).toBe(true);
  });
});

describe("Step 4c — the plan-adherence review", () => {
  const isolated = () => vi.fn(async () => ({ success: true, output: "built" }));

  it("a review that throws persists an error record and the sprint continues", async () => {
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runPlanAdherenceReview).mockImplementation(async function* () {
      throw new Error("reviewer offline");
    } as never);
    const { result } = await run({ ctx: makeCtx({ runIsolatedTask: isolated() }) });
    expect(result).toBeDefined();
    expect(loggedTo(errSpy, "plan-adherence review failed (sprint 1): reviewer offline")).toBe(true);
    const record = await readSprintAdherence(flowDir, RUN_ID, 1);
    expect(JSON.stringify(record)).toContain("reviewer offline");
  });

  it("task verdicts update the plan artifact the later stages read, and unfinished tasks carry over", async () => {
    await writeSprintPlanArtifact(
      flowDir,
      RUN_ID,
      planWith([
        { id: "t1", title: "Build login" },
        { id: "t2", title: "Build logout" },
      ]),
    );
    vi.mocked(evaluateDoneGate).mockResolvedValue({
      pass: false,
      score: 0.2,
      failedCondition: "criteria",
      reason: "unmet",
    } as never);
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runPlanAdherenceReview).mockImplementation(async function* () {
      return {
        rounds: 1,
        adherent: false,
        deviations: ["skipped logout"],
        roundRecords: [],
        stopReason: "no_progress",
        taskVerdicts: [
          { taskId: "t1", title: "Build login", done: true, evidence: "login.ts", touchedTargets: true },
          { taskId: "t2", title: "Build logout", done: false, evidence: "", touchedTargets: false },
        ],
      };
    } as never);
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runItemDebate).mockImplementation(async function* () {
      return { enabled: true, triggered: false, stopReason: "no_items", items: [], selected: [] };
    } as never);
    const { result } = await run({ ctx: makeCtx({ runIsolatedTask: isolated() }) });
    expect(result?.nextFocus).toContain("Plan deviations still open (address these next):\n- skipped logout");
    expect(result?.nextFocus).toContain("Unfinished sprint tasks (continue these):\n- [t2] Build logout");
    const plan = vi.mocked(runItemDebate).mock.calls[0]?.[0].plan as SprintPlanArtifact;
    expect(plan.tasks.map((t) => [t.id, t.status])).toEqual([
      ["t1", "done"],
      ["t2", "pending"],
    ]);
    expect((await readSprintPlanArtifact(flowDir, RUN_ID, 1))?.tasks[0]?.status).toBe("done");
  });

  it("task verdicts that cannot be persisted are logged and the stale artifact stays in use", async () => {
    await writeSprintPlanArtifact(flowDir, RUN_ID, planWith([{ id: "t1", title: "Build login" }]));
    vi.mocked(writeSprintPlanArtifact).mockResolvedValueOnce(false);
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runPlanAdherenceReview).mockImplementation(async function* () {
      return {
        rounds: 1,
        adherent: true,
        deviations: [],
        roundRecords: [],
        stopReason: "approved",
        taskVerdicts: [{ taskId: "t1", title: "Build login", done: true, evidence: "x", touchedTargets: true }],
      };
    } as never);
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runItemDebate).mockImplementation(async function* () {
      return { enabled: true, triggered: false, stopReason: "no_items", items: [], selected: [] };
    } as never);
    await run({ ctx: makeCtx({ runIsolatedTask: isolated() }) });
    expect(loggedTo(errSpy, "could not persist task-verdict statuses for sprint 1 (run run-char-plan)")).toBe(true);
    const plan = vi.mocked(runItemDebate).mock.calls[0]?.[0].plan as SprintPlanArtifact;
    expect(plan.tasks[0]?.status).toBe("pending");
  });

  it("a task-verdict write that throws is logged and the sprint continues", async () => {
    await writeSprintPlanArtifact(flowDir, RUN_ID, planWith([{ id: "t1", title: "Build login" }]));
    vi.mocked(writeSprintPlanArtifact).mockRejectedValueOnce(new Error("plan write failed"));
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runPlanAdherenceReview).mockImplementation(async function* () {
      return {
        rounds: 1,
        adherent: true,
        deviations: [],
        roundRecords: [],
        stopReason: "approved",
        taskVerdicts: [{ taskId: "t1", title: "Build login", done: true, evidence: "x", touchedTargets: true }],
      };
    } as never);
    const { result } = await run({ ctx: makeCtx({ runIsolatedTask: isolated() }) });
    expect(result).toBeDefined();
    expect(
      loggedTo(errSpy, "applying plan-adherence task verdicts failed (sprint 1, run run-char-plan): plan write failed"),
    ).toBe(true);
    expect(existsSync(join(flowDir, "runs", RUN_ID))).toBe(true);
  });
});
