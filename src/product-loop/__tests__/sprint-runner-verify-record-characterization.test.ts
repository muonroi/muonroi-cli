/**
 * Characterization of runSprint Steps 5-9 + C5 — the branches a scoped coverage run
 * (b0d48e76, `vitest run src/product-loop --coverage`) found unexecuted, pinned BEFORE
 * phase 2 moves them out of sprint-runner.ts (docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 *
 * Every collaborator that decides a branch is mocked by module path, so these tests
 * keep applying when the code under test moves to another module that imports the
 * same specifier. Assertions describe what runSprint does TODAY, not what it should do.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
vi.mock("../artifact-io.js", () => ({ appendIteration: vi.fn(), readCriteria: vi.fn(async () => []) }));
vi.mock("../../flow/artifact-io.js", () => ({
  readArtifact: vi.fn(async () => null),
  writeArtifact: vi.fn(async () => undefined),
}));
vi.mock("../phase-tracker-bridge.js", () => ({ postSprintBoundary: vi.fn(async () => undefined) }));
vi.mock("../role-memory.js", () => ({ appendRoleMemory: vi.fn(async () => undefined) }));
vi.mock("../../providers/runtime.js", () => ({ detectProviderForModel: vi.fn(() => "anthropic") }));
vi.mock("../run-spend.js", () => ({ readRunSpendUsd: vi.fn(() => ({ known: false, reason: "test gauge" })) }));
vi.mock("../sprint-self-verify.js", () => ({ runSprintSelfVerify: vi.fn() }));
vi.mock("../verify-floor.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../verify-floor.js")>();
  return { ...orig, runVerifyFloor: vi.fn(), resolveFloorCommands: vi.fn() };
});
vi.mock("../verify-baseline.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../verify-baseline.js")>();
  return { ...orig, floorBaselineWitnessPath: vi.fn(() => null), describeBuildMustFix: vi.fn(() => null) };
});
vi.mock("../verify-fix-loop.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../verify-fix-loop.js")>();
  return { ...orig, runVerifyFixLoop: vi.fn() };
});
vi.mock("../project-registration-check.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../project-registration-check.js")>();
  return {
    ...orig,
    checkProjectRegistration: vi.fn(),
    formatProjectRegistrationNote: vi.fn(() => null),
  };
});
vi.mock("../goal-contradiction-gate.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../goal-contradiction-gate.js")>();
  return { ...orig, runGoalContradictionGate: vi.fn(), writeGoalGateRecord: vi.fn() };
});
vi.mock("../verify-failure-tracking.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../verify-failure-tracking.js")>();
  return { ...orig, loadVerifyFailureSignatures: vi.fn(), recordVerifyFailureAndMaybePush: vi.fn() };
});
vi.mock("../item-debate-runner.js", () => ({ runItemDebate: vi.fn() }));
vi.mock("../undebated-criteria-gate.js", () => ({ readUndebatedGateRecord: vi.fn(async () => null) }));
vi.mock("../item-debate-apply.js", () => ({ applyItemDebateToPlanArtifact: vi.fn() }));
vi.mock("../../flow/run-artifacts.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../flow/run-artifacts.js")>();
  return {
    ...orig,
    writeSprintStructure: vi.fn(orig.writeSprintStructure),
    writeSprintOutcome: vi.fn(orig.writeSprintOutcome),
  };
});

import { runCouncil } from "../../council/index.js";
import { readSprintVerifyFix, writeSprintOutcome, writeSprintStructure } from "../../flow/run-artifacts.js";
import type { StreamChunk, ToolResult } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { runVerifyOrchestration } from "../../verify/orchestrator.js";
import { CB2_oscillation } from "../circuit-breakers.js";
import { evaluateDoneGate } from "../done-gate.js";
import { runGoalContradictionGate, writeGoalGateRecord } from "../goal-contradiction-gate.js";
import { applyItemDebateToPlanArtifact } from "../item-debate-apply.js";
import { runItemDebate } from "../item-debate-runner.js";
import { checkProjectRegistration, formatProjectRegistrationNote } from "../project-registration-check.js";
import { appendRoleMemory } from "../role-memory.js";
import { readRunSpendUsd } from "../run-spend.js";
import { _resetCb2RetryUsed, runSprint } from "../sprint-runner.js";
import { runSprintSelfVerify } from "../sprint-self-verify.js";
import type { IterationState, ProductSpec, RoleSlot } from "../types.js";
import { readUndebatedGateRecord } from "../undebated-criteria-gate.js";
import { describeBuildMustFix, verifyBaselinePath } from "../verify-baseline.js";
import { loadVerifyFailureSignatures, recordVerifyFailureAndMaybePush } from "../verify-failure-tracking.js";
import { type RunVerifyFixLoopArgs, runVerifyFixLoop, type VerifyFixLoopResult } from "../verify-fix-loop.js";
import { resolveFloorCommands, runVerifyFloor, type VerifyFloorResult } from "../verify-floor.js";

const RUN_ID = "run-char-verify";
const NO_ROLES = new Map<RoleSlot, { modelId: string; provider: string; tier?: string }>();
const RECIPE = { testCommands: ["npm test"], coverage: 80, shellInitCommands: [] };

let flowDir: string;
let projectCwd: string;
let errSpy: ReturnType<typeof vi.spyOn>;
let loggerErrorSpy: ReturnType<typeof vi.spyOn>;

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
    sessionId: "sess-char-verify",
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
  opts: {
    roles?: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
    history?: IterationState[];
  } = {},
): Promise<{ chunks: StreamChunk[]; result?: IterationState; error?: unknown; text: string }> {
  const gen = runSprint({
    sprintN: 1,
    ctx: makeCtx(),
    productSpec: makeSpec(),
    roleAssignments: opts.roles ?? NO_ROLES,
    history: opts.history ?? [],
  });
  const chunks: StreamChunk[] = [];
  try {
    while (true) {
      const { value, done } = await gen.next();
      if (done) {
        const text = chunks.map((c) => (c.type === "content" ? (c.content ?? "") : "")).join("");
        return { chunks, result: value as IterationState, text };
      }
      chunks.push(value);
    }
  } catch (error) {
    const text = chunks.map((c) => (c.type === "content" ? (c.content ?? "") : "")).join("");
    return { chunks, error, text };
  }
}

function floor(over: Partial<VerifyFloorResult> = {}): VerifyFloorResult {
  return {
    verdict: "unavailable",
    unavailableReason: "no-commands-discovered",
    checks: [],
    commandsDiscovered: { build: [], test: [] },
    elapsedMs: 1,
    detail: "floor: no commands discovered",
    measuredCoverage: null,
    ...over,
  };
}

function loggedTo(spy: ReturnType<typeof vi.spyOn>, fragment: string): boolean {
  return spy.mock.calls.some((args: unknown[]) => args.some((a) => typeof a === "string" && a.includes(fragment)));
}

/** The done-gate's `lastVerify` / `verifyVerdict` / `recipe` as runSprint handed them over. */
function doneGateInput(): { lastVerify: ToolResult; verifyVerdict: string; recipe: typeof RECIPE | null } {
  const call = vi.mocked(evaluateDoneGate).mock.calls.at(-1);
  if (!call) throw new Error("evaluateDoneGate was not called");
  // biome-ignore lint/suspicious/noExplicitAny: inspecting the mock's argument
  return call[0] as any;
}

let lastFixLoopArgs: RunVerifyFixLoopArgs | undefined;

beforeEach(() => {
  flowDir = mkdtempSync(join(tmpdir(), "char-verify-flow-"));
  projectCwd = mkdtempSync(join(tmpdir(), "char-verify-cwd-"));
  // Reset, not clear: a test's mockRejectedValue must not leak into the next one.
  vi.resetAllMocks();
  _resetCb2RetryUsed(RUN_ID);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  loggerErrorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.mocked(CB2_oscillation).mockReturnValue({ halt: false, delta_t: 0, delta_t_minus_1: 0 } as never);
  vi.mocked(evaluateDoneGate).mockResolvedValue({ pass: true, score: 1 } as never);
  vi.mocked(runVerifyOrchestration).mockResolvedValue({
    success: true,
    output: "VERIFY_PASS\n",
    verifyRecipe: RECIPE,
  } as never);
  vi.mocked(runCouncil).mockImplementation(async function* () {
    yield { type: "content", content: "council planning..." };
    return "synthesis text from council";
  } as never);
  vi.mocked(runVerifyFloor).mockResolvedValue(floor());
  vi.mocked(resolveFloorCommands).mockReturnValue({ build: [], test: [] });
  vi.mocked(checkProjectRegistration).mockResolvedValue(undefined as never);
  vi.mocked(runSprintSelfVerify).mockResolvedValue({ ran: false, skipReason: "disabled" });
  vi.mocked(runGoalContradictionGate).mockResolvedValue({
    fired: false,
    source: "disabled",
    detail: "",
    contradictions: [],
  });
  vi.mocked(writeGoalGateRecord).mockResolvedValue(true);
  vi.mocked(loadVerifyFailureSignatures).mockResolvedValue({});
  vi.mocked(recordVerifyFailureAndMaybePush).mockResolvedValue(undefined as never);
  vi.mocked(readRunSpendUsd).mockReturnValue({ known: false, reason: "test gauge" });
  lastFixLoopArgs = undefined;
  // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
  vi.mocked(runVerifyFixLoop).mockImplementation(async function* (args: RunVerifyFixLoopArgs) {
    lastFixLoopArgs = args;
    return {
      enabled: false,
      triggered: false,
      rounds: [],
      stopReason: "disabled",
      final: args.initial,
    } satisfies VerifyFixLoopResult;
  } as never);
  // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
  vi.mocked(runItemDebate).mockImplementation(async function* () {
    return { enabled: false, triggered: false, stopReason: "disabled", items: [], selected: [] };
  } as never);
});

afterEach(() => {
  errSpy.mockRestore();
  loggerErrorSpy.mockRestore();
  rmSync(flowDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  rmSync(projectCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("Step 5 verify pass — the deterministic floor's failure and merge paths", () => {
  it("a floor that throws while confirming a claimed PASS downgrades the verdict to ERROR", async () => {
    vi.mocked(runVerifyFloor).mockRejectedValue(new Error("floor exploded"));
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("ERROR");
    expect(text).toContain("verdict downgraded to ERROR — the deterministic floor could not run: floor exploded");
    expect(doneGateInput().lastVerify.error).toContain("[verify-floor] floor could not run: floor exploded");
    expect(loggedTo(loggerErrorSpy, "verify floor threw (sprint 1")).toBe(true);
  });

  it("a floor that throws on an UNKNOWN verdict leaves it UNKNOWN and re-derives test commands", async () => {
    vi.mocked(runVerifyOrchestration).mockResolvedValue({
      success: true,
      output: "no marker here",
      verifyRecipe: { ...RECIPE, testCommands: [] },
    } as never);
    vi.mocked(runVerifyFloor).mockRejectedValue(new Error("floor exploded"));
    vi.mocked(resolveFloorCommands).mockReturnValue({ build: [], test: ["bun run test"] });
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("UNKNOWN");
    expect(text).toContain("the deterministic floor could not run (floor exploded) — verdict left at UNKNOWN");
    expect(resolveFloorCommands).toHaveBeenCalledWith(projectCwd);
    expect(doneGateInput().recipe?.testCommands).toEqual(["bun run test"]);
  });

  it("a failed test-command re-derivation is logged and leaves the recipe's commands as emitted", async () => {
    vi.mocked(runVerifyFloor).mockRejectedValue(new Error("floor exploded"));
    vi.mocked(resolveFloorCommands).mockImplementation(() => {
      throw new Error("probe failed");
    });
    const { result } = await run();
    expect(result).toBeDefined();
    expect(loggedTo(loggerErrorSpy, "could not derive test commands for the done-gate (sprint 1")).toBe(true);
    expect(doneGateInput().recipe?.testCommands).toEqual(["npm test"]);
  });

  it("a measured coverage figure replaces the asserted one and is stamped measured", async () => {
    vi.mocked(runVerifyFloor).mockResolvedValue(
      floor({
        verdict: "pass",
        unavailableReason: undefined,
        measuredCoverage: 42,
        commandsDiscovered: { build: [], test: ["npm test"] },
        detail: "floor passed",
      }),
    );
    await run();
    // biome-ignore lint/suspicious/noExplicitAny: coverageSource is not on the test's RECIPE type
    const recipe = doneGateInput().recipe as any;
    expect(recipe.coverage).toBe(42);
    expect(recipe.coverageSource).toBe("measured");
  });

  it("an unreadable baseline (not ENOENT) is logged and the structure check still runs", async () => {
    // A directory where the file should be: readFile fails with EISDIR, not ENOENT.
    mkdirSync(verifyBaselinePath(flowDir, RUN_ID), { recursive: true });
    await run();
    expect(loggedTo(errSpy, "could not read verify-baseline.json for structure check (sprint 1")).toBe(true);
    expect(checkProjectRegistration).toHaveBeenCalledWith({ cwd: projectCwd, baseline: null });
  });

  it("an unparseable baseline is logged and the goal gate gets no base commit", async () => {
    const p = verifyBaselinePath(flowDir, RUN_ID);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, "{not json", "utf8");
    await run();
    expect(loggedTo(errSpy, "verify-baseline.json parse failed for structure check (sprint 1")).toBe(true);
    expect(vi.mocked(runGoalContradictionGate).mock.calls[0]?.[0].sinceCommit).toBeUndefined();
  });

  it("a parsed baseline's gitCommit becomes the goal gate's base commit", async () => {
    const p = verifyBaselinePath(flowDir, RUN_ID);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify({ gitCommit: "abc1234" }), "utf8");
    await run();
    expect(vi.mocked(runGoalContradictionGate).mock.calls[0]?.[0].sinceCommit).toBe("abc1234");
  });

  it("a throwing project-registration check is logged and the sprint continues", async () => {
    vi.mocked(checkProjectRegistration).mockRejectedValue(new Error("git missing"));
    const { result } = await run();
    expect(result?.lastVerifyResult).toBe("PASS");
    expect(loggedTo(errSpy, "project-registration check failed (sprint 1, run run-char-verify): git missing")).toBe(
      true,
    );
  });
});

describe("Step 5 driver — the verify-fix loop's callbacks and failure", () => {
  it("the cheap floor re-check reports the floor's evidence and must-fix note", async () => {
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runVerifyFixLoop).mockImplementation(async function* (args: RunVerifyFixLoopArgs) {
      lastFixLoopArgs = args;
      return { enabled: true, triggered: false, rounds: [], stopReason: "not_triggered", final: args.initial };
    } as never);
    await run();
    vi.mocked(runVerifyFloor).mockResolvedValue(
      floor({
        verdict: "fail",
        unavailableReason: undefined,
        detail: "build broke",
        delta: { verdict: "fail" } as never,
      }),
    );
    vi.mocked(describeBuildMustFix).mockReturnValue("MUST FIX: build");
    const outcome = await lastFixLoopArgs?.runFloorRecheck?.("round-1");
    expect(outcome).toMatchObject({ ranOk: true, floorDetail: "build broke", floorMustFixNote: "MUST FIX: build" });
  });

  it("a cheap re-check whose floor throws is inconclusive, logged with the round label", async () => {
    await run();
    vi.mocked(runVerifyFloor).mockRejectedValue(new Error("recheck boom"));
    const outcome = await lastFixLoopArgs?.runFloorRecheck?.("round-2");
    expect(outcome).toEqual({ ranOk: false });
    expect(
      loggedTo(loggerErrorSpy, "verify-fix cheap floor re-check threw (sprint 1, run run-char-verify, round-2)"),
    ).toBe(true);
  });

  it("the loop's re-verify callback runs the same verify+floor pass with the round label", async () => {
    await run();
    const pass = lastFixLoopArgs?.runVerifyPass("round-1");
    const chunks: StreamChunk[] = [];
    let outcome: unknown;
    while (pass) {
      const step = await pass.next();
      if (step.done) {
        outcome = step.value;
        break;
      }
      chunks.push(step.value);
    }
    expect(outcome).toMatchObject({ verifyVerdict: "PASS" });
    // biome-ignore lint/suspicious/noExplicitAny: phase chunk payload
    expect(chunks.some((c: any) => JSON.stringify(c).includes("sprint-1-verification-round-1"))).toBe(true);
  });

  it("a throwing verify-fix loop persists an error record and the sprint continues", async () => {
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runVerifyFixLoop).mockImplementation(async function* () {
      throw new Error("loop broke");
    } as never);
    const { result } = await run();
    expect(result?.lastVerifyResult).toBe("PASS");
    expect(loggedTo(errSpy, "verify-fix loop failed (sprint 1): loop broke")).toBe(true);
    const record = await readSprintVerifyFix(flowDir, RUN_ID, 1);
    expect(record).toMatchObject({ stopReason: "error", errorMessage: "loop broke", triggered: false, enabled: true });
  });

  it("a structure record that cannot be persisted is logged and never fails the sprint", async () => {
    vi.mocked(checkProjectRegistration).mockResolvedValue({ status: "ok", ecosystems: [] } as never);
    vi.mocked(writeSprintStructure).mockRejectedValueOnce(new Error("disk full"));
    const { result } = await run();
    expect(result).toBeDefined();
    expect(
      loggedTo(
        errSpy,
        "could not persist the project-registration check record (sprint 1, run run-char-verify): disk full",
      ),
    ).toBe(true);
  });
});

describe("Steps 5b-5c — self-verify, goal gate, failure tracking", () => {
  it("a self-verify FAIL downgrades the verdict and appends its detail to the verify error", async () => {
    vi.mocked(runSprintSelfVerify).mockResolvedValue({ ran: true, verdict: "fail", detail: "ui broke", elapsedMs: 7 });
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("FAIL");
    expect(text).toContain("verdict downgraded to FAIL by Tier 1 self-QA (7ms)");
    expect(doneGateInput().lastVerify.error).toContain("[self-verify] ui broke");
    // The goal gate only runs on PASS, so the downgrade routes it to the skip record.
    expect(runGoalContradictionGate).not.toHaveBeenCalled();
  });

  it("a self-verify PASS is announced and leaves the verdict", async () => {
    vi.mocked(runSprintSelfVerify).mockResolvedValue({ ran: true, verdict: "pass", elapsedMs: 9 });
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("PASS");
    expect(text).toContain("Tier 1 PASS (9ms) — UI/harness regressions checked.");
  });

  it("a self-verify that throws is logged, surfaced, and leaves the verdict standing", async () => {
    vi.mocked(runSprintSelfVerify).mockRejectedValue(new Error("spawn EPERM"));
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("PASS");
    expect(text).toContain("Tier 1 self-QA did not run for sprint 1: spawn EPERM");
    expect(doneGateInput().lastVerify.error).toContain("[self-verify] did not run: spawn EPERM");
    expect(loggedTo(errSpy, "self-verify failed to run (sprint 1, run run-char-verify): spawn EPERM")).toBe(true);
  });

  it("a goal gate that throws records a gate-error outcome and announces the unchecked sprint", async () => {
    vi.mocked(runGoalContradictionGate).mockRejectedValue(new Error("judge offline"));
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("PASS");
    expect(text).toContain("Sprint 1 was NOT checked against the goal: judge offline");
    expect(loggedTo(loggerErrorSpy, "goal-contradiction gate failed to run (sprint 1)")).toBe(true);
    const record = vi.mocked(writeGoalGateRecord).mock.calls.at(-1)?.[1];
    expect(record).toMatchObject({ source: "gate-error", detail: "judge offline" });
  });

  it("a goal gate whose failure record also fails logs both and still announces", async () => {
    vi.mocked(runGoalContradictionGate).mockRejectedValue(new Error("judge offline"));
    vi.mocked(writeGoalGateRecord).mockRejectedValue(new Error("record lost"));
    const { result, text } = await run();
    expect(result).toBeDefined();
    expect(text).toContain("Sprint 1 was NOT checked against the goal: judge offline");
    expect(loggedTo(loggerErrorSpy, "could not record the goal gate's failure (sprint 1)")).toBe(true);
  });

  it("a skipped goal gate whose record cannot be written is logged and still announced", async () => {
    vi.mocked(runVerifyOrchestration).mockResolvedValue({
      success: true,
      output: "VERIFY_FAIL\n",
      verifyRecipe: RECIPE,
    } as never);
    vi.mocked(writeGoalGateRecord).mockRejectedValue(new Error("record lost"));
    const { result, text } = await run();
    expect(result?.lastVerifyResult).toBe("FAIL");
    expect(text).toContain("Sprint 1 was NOT checked against the goal — verify verdict was FAIL, not PASS.");
    expect(loggedTo(loggerErrorSpy, "could not record the skipped goal gate (sprint 1)")).toBe(true);
  });

  it("a failure-tracking rejection on a FAIL verdict never derails the sprint", async () => {
    vi.mocked(runVerifyOrchestration).mockResolvedValue({
      success: true,
      output: "VERIFY_FAIL\n",
      verifyRecipe: RECIPE,
    } as never);
    vi.mocked(recordVerifyFailureAndMaybePush).mockRejectedValue(new Error("tracking down"));
    const { result } = await run();
    expect(result?.lastVerifyResult).toBe("FAIL");
    expect(recordVerifyFailureAndMaybePush).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, cwd: projectCwd, verifyCommand: "unknown", fileTouched: "unknown" }),
    );
  });
});

describe("Step 7 — the CB-2 one-shot retry bonus, through runSprint", () => {
  beforeEach(() => {
    vi.mocked(CB2_oscillation).mockReturnValue({ halt: true, delta_t: 0.1, delta_t_minus_1: -0.1 } as never);
  });

  it("halts when no failure signature was pushed to EE", async () => {
    const { error } = await run();
    expect(String(error)).toContain(
      "Halted by circuit breaker: oscillation detected (delta_t=0.100, delta_t-1=-0.100)",
    );
  });

  it("halts when the signatures cannot be read (fail-open: no bonus)", async () => {
    vi.mocked(loadVerifyFailureSignatures).mockRejectedValue(new Error("unreadable"));
    const { error } = await run();
    expect(String(error)).toContain("Halted by circuit breaker");
  });

  it("grants the bonus once per run when a signature reached count 3, then halts", async () => {
    vi.mocked(loadVerifyFailureSignatures).mockResolvedValue({ sig: { count: 3 } } as never);
    const first = await run();
    expect(first.error).toBeUndefined();
    expect(first.text).toContain("CB-2 oscillation detected but skipping halt (EE-push retry bonus consumed).");
    const second = await run();
    expect(String(second.error)).toContain("Halted by circuit breaker");
  });
});

describe("Steps 8-9 — cost, artifacts, memory", () => {
  it("a readable gauge at both boundaries records the measured sprint cost", async () => {
    vi.mocked(readRunSpendUsd)
      .mockReturnValueOnce({ known: true, usd: 1, sessionIds: ["s"] })
      .mockReturnValueOnce({ known: true, usd: 1.75, sessionIds: ["s"] });
    const { result } = await run();
    expect(result?.costUsd).toBeCloseTo(0.75, 10);
    expect(result?.actualCost).toBeCloseTo(0.75, 10);
  });

  it("a gauge blind at the end only is UNMEASURED with the end's reason", async () => {
    vi.mocked(readRunSpendUsd)
      .mockReturnValueOnce({ known: true, usd: 1, sessionIds: ["s"] })
      .mockReturnValueOnce({ known: false, reason: "end blind" });
    const { result } = await run();
    expect(result?.costUsd).toBe(0);
    const call = loggerErrorSpy.mock.calls.find((a: unknown[]) => String(a[1]).includes("cost is UNMEASURED"));
    expect(call?.[2]).toMatchObject({ reason: "end blind" });
  });

  it("a project-registration note that cannot be formatted is logged and the report still lands", async () => {
    vi.mocked(formatProjectRegistrationNote).mockImplementation(() => {
      throw new Error("format broke");
    });
    const { result } = await run();
    expect(result).toBeDefined();
    expect(
      loggedTo(errSpy, "could not format the project-registration note (sprint 1, run run-char-verify): format broke"),
    ).toBe(true);
  });

  it("an outcome record that cannot be written is logged and the sprint still returns", async () => {
    vi.mocked(writeSprintOutcome).mockRejectedValueOnce(new Error("outcome lost"));
    const { result } = await run();
    expect(result?.sprintN).toBe(1);
    expect(
      loggedTo(errSpy, "could not persist the sprint 1 outcome/verify artifacts (run run-char-verify): outcome lost"),
    ).toBe(true);
  });

  it("every assigned role gets a memory line, and a rejected append is non-fatal", async () => {
    vi.mocked(appendRoleMemory).mockRejectedValueOnce(new Error("memory full"));
    const roles = new Map<RoleSlot, { modelId: string; provider: string }>([
      ["PO", { modelId: "m-po", provider: "p" }],
      ["Reviewer", { modelId: "m-rev", provider: "p" }],
    ]);
    const { result } = await run({ roles });
    expect(result).toBeDefined();
    expect(appendRoleMemory).toHaveBeenCalledTimes(2);
    expect(vi.mocked(appendRoleMemory).mock.calls.map((c) => c[2])).toEqual(["PO", "Reviewer"]);
    expect(vi.mocked(appendRoleMemory).mock.calls[0]?.[4]).toBe("Sprint 1: verify=PASS, score=1.00, pass=true");
  });
});

describe("C5 — per-item debate failure paths", () => {
  it("unreadable stance rows are logged and the debate runs without them", async () => {
    vi.mocked(readUndebatedGateRecord).mockRejectedValue(new Error("rows lost"));
    await run();
    expect(
      loggedTo(
        errSpy,
        "could not read undebated-criteria stance rows for item-debate (sprint 1, run run-char-verify): rows lost",
      ),
    ).toBe(true);
    expect(vi.mocked(runItemDebate).mock.calls[0]?.[0]).toMatchObject({ stanceRows: undefined, runId: RUN_ID });
  });

  it("a ruling that cannot be applied is logged and the sprint still returns", async () => {
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runItemDebate).mockImplementation(async function* () {
      return {
        enabled: true,
        triggered: true,
        stopReason: "completed",
        items: [{ taskId: "t1" }],
        selected: [],
      };
    } as never);
    vi.mocked(applyItemDebateToPlanArtifact).mockImplementation(() => {
      throw new Error("apply broke");
    });
    const { result } = await run();
    expect(result?.sprintN).toBe(1);
    expect(
      loggedTo(errSpy, "applying the item-debate ruling failed (sprint 1, run run-char-verify): apply broke"),
    ).toBe(true);
  });

  it("the debate receives the fix loop's triggered flag and the sprint's council topic", async () => {
    // biome-ignore lint/correctness/useYield: a mock stage that yields nothing
    vi.mocked(runVerifyFixLoop).mockImplementation(async function* (args: RunVerifyFixLoopArgs) {
      return { enabled: true, triggered: true, rounds: [], stopReason: "pass", final: args.initial };
    } as never);
    await run();
    const args = vi.mocked(runItemDebate).mock.calls[0]?.[0];
    expect(args?.verifyFix).toEqual({ triggered: true });
    expect(args?.councilTopic).toContain("Plan sprint 1 for product: test idea");
    expect(args?.cwd).toBe(projectCwd);
  });
});
