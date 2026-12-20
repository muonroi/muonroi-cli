/**
 * Golden characterization of `verify-fix-loop.ts`, recorded on the UNSPLIT module
 * (plan: docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md) so the split
 * can prove it changed nothing observable.
 *
 * One ordered trace per scenario: every clock read (`nowFn`), `onRoundStart`,
 * `runIsolatedGuarded` (label, deadline, signal/observation presence), the fixer
 * request (full prompt), `runFloorRecheck` / `runVerifyPass` calls, every chunk the
 * loop yields, and the first line of every `console.error` — then the result.
 * Plus pure tables for the config readers, the trigger / identity / key / cheap-
 * recheck eligibility, and the fixer prompt.
 *
 * `runIsolatedGuarded` is replaced by a pass-through spy on the module path
 * `../plan-adherence-review.js`: it pins that every module calling it still
 * imports it through that specifier, and lets one scenario make it throw (the
 * only way to reach the loop's "fixer threw" catch).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk, TaskRequest, ToolResult, VerifyRecipe } from "../../types/index.js";
import type { ProjectRegistrationCheckResult } from "../project-registration-check.js";
import type { FloorDelta } from "../verify-baseline.js";
import {
  buildFixPrompt,
  computeFailureKey,
  computeVerifyFixTrigger,
  deriveFailureIdentity,
  type FloorRecheckOutcome,
  getVerifyFixDeadlineMs,
  getVerifyFixFixerDeadlineMs,
  getVerifyFixRoundLimit,
  isCheapRecheckEligible,
  isCheapRecheckEnabled,
  isFailureKeyUndecidable,
  isFixerTimeoutFailure,
  type RunVerifyFixLoopArgs,
  runVerifyFixLoop,
  type VerifyPassOutcome,
} from "../verify-fix-loop.js";
import type { FloorCheck } from "../verify-floor.js";

const guard = vi.hoisted(() => ({
  throwNext: null as string | null,
  trace: null as string[] | null,
}));

vi.mock("../plan-adherence-review.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../plan-adherence-review.js")>();
  return {
    ...orig,
    runIsolatedGuarded: vi.fn(async (...a: Parameters<typeof orig.runIsolatedGuarded>) => {
      const [, , label, opts] = a;
      guard.trace?.push(
        `guarded ${label} deadlineMs=${opts?.deadlineMs} signal=${opts?.abortSignal ? "yes" : "no"} observation=${opts?.observation ? JSON.stringify(opts.observation) : "none"}`,
      );
      if (guard.throwNext) {
        const msg = guard.throwNext;
        guard.throwNext = null;
        throw new Error(msg);
      }
      return orig.runIsolatedGuarded(...a);
    }),
  };
});

const ENV_KEYS = [
  "MUONROI_IDEAL_VERIFY_FIX_ROUNDS",
  "MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS",
  "MUONROI_IDEAL_VERIFY_FIX_FIXER_MS",
  "MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK",
] as const;
const savedEnv: Record<string, string | undefined> = {};
let errors: string[] = [];

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    const first = String(a[0]).split("\n")[0];
    errors.push(first);
    guard.trace?.push(`console.error ${first}`);
  });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  guard.trace = null;
  guard.throwNext = null;
  vi.restoreAllMocks();
});

// ── fixtures ────────────────────────────────────────────────────────────────

function recipe(overrides: Partial<VerifyRecipe> = {}): VerifyRecipe {
  return {
    ecosystem: "node",
    appKind: "cli",
    appLabel: "app",
    shellInitCommands: [],
    bootstrapCommands: [],
    installCommands: [],
    buildCommands: [],
    testCommands: ["npm test"],
    smokeKind: "none",
    evidence: [],
    notes: [],
    coverage: 80,
    ...overrides,
  };
}

function outcome(overrides: Partial<VerifyPassOutcome> & Pick<VerifyPassOutcome, "verifyVerdict">): VerifyPassOutcome {
  return {
    verifyResult: { success: overrides.verifyVerdict === "PASS", output: `verify output (${overrides.verifyVerdict})` },
    recipeFromVerify: recipe(),
    ...overrides,
  };
}

function buildFloor(overrides: Partial<FloorDelta> = {}): FloorDelta {
  return {
    verdict: "fail",
    failureKind: "build-failed",
    failedCommand: "dotnet build",
    newlyFailing: [],
    preExisting: [],
    fixed: [],
    buildAlreadyBroken: false,
    rule: "delta",
    runIdVerified: true,
    ...overrides,
  };
}

function testFloor(kind: FloorDelta["failureKind"], newlyFailing: string[] = []): FloorDelta {
  return {
    verdict: "fail",
    failureKind: kind,
    failedCommand: "npm test",
    newlyFailing,
    preExisting: [],
    fixed: [],
    buildAlreadyBroken: false,
    rule: "delta",
    runIdVerified: true,
  };
}

const passFloor: FloorDelta = {
  verdict: "pass",
  newlyFailing: [],
  preExisting: [],
  fixed: [],
  buildAlreadyBroken: false,
  rule: "delta",
  runIdVerified: true,
};

function buildCheck(errorSet: string[], overrides: Partial<FloorCheck> = {}): FloorCheck {
  return {
    kind: "build",
    command: "dotnet build",
    exitCode: 1,
    ok: false,
    timedOut: false,
    outputTail: "",
    elapsedMs: 100,
    errorSet,
    ...overrides,
  };
}

function testCheck(failingTests: string[]): FloorCheck {
  return {
    kind: "test",
    command: "npm test",
    exitCode: 1,
    ok: false,
    timedOut: false,
    outputTail: "",
    elapsedMs: 50,
    failingTests,
  };
}

const violation: ProjectRegistrationCheckResult = {
  ecosystems: [
    {
      ecosystem: "C#",
      solutionFile: "Acme.sln",
      unregistered: [
        { manifest: "src/B/B.csproj", reason: "not referenced", solutionFile: "Acme.sln" },
        { manifest: "src/A/A.csproj", reason: "not referenced", solutionFile: "Acme.sln" },
        { manifest: "src/C/C.csproj", reason: "ambiguous" },
      ],
      status: "violations",
    },
  ],
  addedFilesSource: "git-diff+status",
  addedFilesCount: 3,
};

const noViolation: ProjectRegistrationCheckResult = {
  ecosystems: [{ ecosystem: "C#", solutionFile: "Acme.sln", unregistered: [], status: "ok" }],
  addedFilesSource: "git-diff+status",
  addedFilesCount: 1,
};

const PASS = outcome({ verifyVerdict: "PASS", floorDelta: passFloor });

// ── scenario harness ────────────────────────────────────────────────────────

type FixerStep = ToolResult | "throw-guard" | ((req: TaskRequest, ctl: Ctl) => ToolResult);
type RecheckStep = FloorRecheckOutcome | "throw";
type PassStep = VerifyPassOutcome | "throw";

interface Ctl {
  advance: (ms: number) => void;
  abort: () => void;
}

interface Scenario {
  initial: VerifyPassOutcome;
  fixer?: FixerStep[] | null;
  rechecks?: RecheckStep[] | null;
  passes?: PassStep[];
  maxRounds?: number;
  maxTotalMs?: number;
  maxFixerMs?: number;
  /** Clock advance added after every clock read (default 1). */
  tick?: number;
  preAbort?: boolean;
  onRoundStart?: "record" | "throw" | null;
  env?: Partial<Record<(typeof ENV_KEYS)[number], string>>;
  /** Clock advance applied when `runFloorRecheck` is called. */
  advanceOnRecheck?: number;
  /** Leave maxTotalMs / maxFixerMs unset so the env readers decide. */
  envLimits?: boolean;
}

async function record(s: Scenario): Promise<string> {
  for (const [k, v] of Object.entries(s.env ?? {})) process.env[k] = v;
  const trace: string[] = [];
  guard.trace = trace;
  let t = 1000;
  const tick = s.tick ?? 1;
  const nowFn = (): number => {
    const v = t;
    trace.push(`now ${v}`);
    t += tick;
    return v;
  };
  const ac = new AbortController();
  if (s.preAbort) ac.abort();
  const ctl: Ctl = {
    advance: (ms) => {
      t += ms;
    },
    abort: () => ac.abort(),
  };

  let fi = 0;
  const runIsolatedTask =
    s.fixer === null
      ? undefined
      : async (req: TaskRequest, opts?: { abortSignal?: AbortSignal; onActivity?: (d: string) => void }) => {
          trace.push(
            `fixer agent=${req.agent} model=${req.modelId} desc=${JSON.stringify(req.description)} opts=${opts ? Object.keys(opts).join(",") : "none"}`,
          );
          trace.push(`fixer prompt:\n${req.prompt}`);
          const steps = s.fixer ?? [{ success: true, output: "fixed it" }];
          const step = steps[Math.min(fi, steps.length - 1)];
          fi++;
          if (typeof step === "function") return step(req, ctl);
          if (step === "throw-guard") throw new Error("unreachable");
          return step;
        };
  // The guard throw is armed per fixer step.
  const armGuard = (): void => {
    const steps = s.fixer ?? [];
    if (steps[Math.min(fi, Math.max(0, steps.length - 1))] === "throw-guard") {
      guard.throwNext = "guard exploded";
      fi++;
    }
  };

  let ri = 0;
  const runFloorRecheck =
    s.rechecks === undefined || s.rechecks === null
      ? undefined
      : async (label: string): Promise<FloorRecheckOutcome> => {
          trace.push(`recheck ${label}`);
          if (s.advanceOnRecheck) t += s.advanceOnRecheck;
          const steps = s.rechecks as RecheckStep[];
          const step = steps[Math.min(ri, steps.length - 1)];
          ri++;
          if (step === "throw") throw new Error("floor spawn failed");
          return step;
        };

  let pi = 0;
  async function* runVerifyPass(label: string): AsyncGenerator<StreamChunk, VerifyPassOutcome, unknown> {
    trace.push(`verifyPass ${label}`);
    yield { type: "content", content: `pass-chunk ${label}` };
    const steps = s.passes ?? [PASS];
    const step = steps[Math.min(pi, steps.length - 1)];
    pi++;
    if (step === "throw") throw new Error("verify sub-agent crashed");
    return step;
  }

  const args: RunVerifyFixLoopArgs = {
    sprintN: 3,
    planSynthesis: "PLAN: wire the widget",
    openTasks: ["[t1] wire the widget", "[t2] add tests"],
    fixModelId: "fix-model",
    runIsolatedTask: runIsolatedTask as RunVerifyFixLoopArgs["runIsolatedTask"],
    initial: s.initial,
    runVerifyPass,
    nowFn,
    abortSignal: ac.signal,
    ...(s.maxRounds !== undefined ? { maxRounds: s.maxRounds } : {}),
    ...(s.envLimits ? {} : { maxTotalMs: s.maxTotalMs ?? 1_000_000, maxFixerMs: s.maxFixerMs ?? 60_000 }),
    ...(runFloorRecheck ? { runFloorRecheck } : {}),
    ...(s.onRoundStart === null
      ? {}
      : {
          onRoundStart: (round: number) => {
            trace.push(`onRoundStart ${round}`);
            armGuard();
            if (s.onRoundStart === "throw") throw new Error("stage emit failed");
          },
        }),
  };

  const gen = runVerifyFixLoop(args);
  let result: unknown;
  while (true) {
    const n = await gen.next();
    if (n.done) {
      result = n.value;
      break;
    }
    trace.push(`chunk ${n.value.type} ${JSON.stringify((n.value as { content?: string }).content)}`);
  }
  return `${trace.join("\n")}\n--- result ---\n${JSON.stringify(result, null, 2)}`;
}

const fixerOk = (output: string): ToolResult => ({ success: true, output });
const timeout = (round: number): ToolResult => ({
  success: false,
  output: "",
  error: `verify-fix-s3-r${round} exceeded 60000ms deadline (timeout); observed 0 sub-agent activity events before the timeout`,
});

// ── run-loop scenarios ──────────────────────────────────────────────────────

describe("verify-fix-loop golden: gate before any round", () => {
  it("disabled: maxRounds 0 on a triggered failure", async () => {
    expect(
      await record({ initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }), maxRounds: 0 }),
    ).toMatchSnapshot();
  });

  it("disabled via env ROUNDS=0 on a skipped failure", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "FAIL",
          floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "pre-existing" }),
        }),
        env: { MUONROI_IDEAL_VERIFY_FIX_ROUNDS: "0" },
      }),
    ).toMatchSnapshot();
  });

  it("not triggered: pre-existing build only (skip chunk)", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "FAIL",
          floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "pre-existing" }),
        }),
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("not triggered: clean pass", async () => {
    expect(await record({ initial: PASS, maxRounds: 2 })).toMatchSnapshot();
  });

  it("not triggered: FAIL with empty output is not_actionable", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, output: "   " } }),
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("not triggered: gate could not run", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("gate-could-not-run") }),
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("no isolated-task capability", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: null,
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("aborted before round 1", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        preAbort: true,
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("deadline already spent before round 1", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        maxTotalMs: 1,
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("env defaults: invalid rounds / deadline / fixer values are logged and defaulted", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, error: "error TS2304: nope" } }),
        env: {
          MUONROI_IDEAL_VERIFY_FIX_ROUNDS: "two",
          MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS: "0",
          MUONROI_IDEAL_VERIFY_FIX_FIXER_MS: "-5",
        },
        envLimits: true,
        passes: [
          outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, error: "error TS2322: still" } }),
          PASS,
        ],
      }),
    ).toMatchSnapshot();
  });
});

describe("verify-fix-loop golden: full re-verify rounds", () => {
  it("verify_verdict FAIL -> fixer ok -> re-verify passes", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "FAIL",
          verifyResult: { success: false, output: "out", error: "error CS0246: type missing" },
          floorChecks: [testCheck(["Suite.b", "Suite.a"])],
          floorMustFixNote: "Fix the type reference first.",
        }),
        fixer: [fixerOk("  patched the reference  ")],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("onRoundStart throws: logged, the round still runs", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "UNKNOWN", verifyResult: { success: false, output: "could not tell" } }),
        onRoundStart: "throw",
        fixer: [fixerOk("")],
        maxRounds: 1,
        passes: [PASS],
      }),
    ).toMatchSnapshot();
  });

  it("no onRoundStart callback", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        onRoundStart: null,
        maxRounds: 1,
        passes: [PASS],
      }),
    ).toMatchSnapshot();
  });

  it("no_progress: the same test regression after a full pass (cheap recheck disabled by env)", async () => {
    const fail = outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.b", "T.a"]) });
    expect(
      await record({
        initial: fail,
        env: { MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK: "0" },
        rechecks: [{ ranOk: true, floorDelta: testFloor("test-regression", ["T.a"]) }],
        maxRounds: 3,
        passes: [fail],
      }),
    ).toMatchSnapshot();
  });

  it("round cap: the failure changes every round", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, error: "error TS1000: a" } }),
        maxRounds: 2,
        passes: [
          outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, error: "error TS2000: b" } }),
          outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, error: "error TS3000: c" } }),
        ],
      }),
    ).toMatchSnapshot();
  });

  it("undecidable: plain prose twice runs to the round cap", async () => {
    const prose = outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, output: "it is broken" } });
    expect(await record({ initial: prose, maxRounds: 2, passes: [prose, prose] })).toMatchSnapshot();
  });

  it("re-verify throws", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", verifyResult: { success: false, output: "broken" } }),
        fixer: [fixerOk(`done ${"x".repeat(700)}`)],
        passes: ["throw"],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("registration violation + build failure: combined identity, full pass, then fixed", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "PASS",
          floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "unattributable" }),
          floorChecks: [buildCheck(["CS2", "CS1"])],
          structureCheck: violation,
        }),
        rechecks: [{ ranOk: true, floorDelta: passFloor }],
        maxRounds: 3,
        passes: [
          outcome({ verifyVerdict: "PASS", floorDelta: passFloor, structureCheck: violation }),
          outcome({ verifyVerdict: "PASS", floorDelta: passFloor, structureCheck: noViolation }),
        ],
      }),
    ).toMatchSnapshot();
  });

  it("measured zero coverage triggers and a full pass clears it", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "PASS",
          recipeFromVerify: recipe({ coverage: 0, coverageSource: "measured" }),
        }),
        maxRounds: 1,
        passes: [PASS],
      }),
    ).toMatchSnapshot();
  });
});

describe("verify-fix-loop golden: fixer outcomes", () => {
  it("runIsolatedGuarded throws: fixer-threw catch", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: ["throw-guard"],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("runIsolatedTask rejects: the guard turns it into a plain failure", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: [
          () => {
            throw new Error("provider socket reset");
          },
        ],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("abort fires during the fixer: stop before the re-verify", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: [
          (_req, ctl) => {
            ctl.abort();
            return { success: true, output: "half done" };
          },
        ],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("deadline elapses during a failed fixer: stop as deadline before any timeout handling", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: [
          (_req, ctl) => {
            ctl.advance(5000);
            return { success: false, output: "", error: "" };
          },
        ],
        maxTotalMs: 3000,
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("plain (non-timeout) fixer failure stops as error", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor(), floorChecks: [buildCheck(["CS1"])] }),
        fixer: [{ success: false, output: "", error: "model refused: the flaky timeout test" }],
        rechecks: [{ ranOk: true, floorDelta: buildFloor() }],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("fixer failure without an error text", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: [{ success: false, output: "" }],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });
});

describe("verify-fix-loop golden: D12 re-check after a fixer timeout", () => {
  it("ineligible identity (zero_coverage): error stop, no recheck", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "PASS",
          recipeFromVerify: recipe({ coverage: 0, coverageSource: "measured" }),
        }),
        fixer: [timeout(1)],
        rechecks: [{ ranOk: true, floorDelta: buildFloor() }],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("recheck shows the same failure: no_progress", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor(), floorChecks: [buildCheck(["CS1"])] }),
        fixer: [timeout(1)],
        rechecks: [{ ranOk: true, floorDelta: buildFloor(), floorChecks: [buildCheck(["CS1"])], floorDetail: "D" }],
        maxRounds: 3,
      }),
    ).toMatchSnapshot();
  });

  it("recheck shows a changed failure: continue; round 2 fixer ok; full pass passes", async () => {
    expect(
      await record({
        initial: outcome({
          verifyVerdict: "FAIL",
          floorDelta: buildFloor(),
          floorChecks: [buildCheck(["CS1"])],
          floorDetail: "initial detail",
          floorMustFixNote: "initial note",
        }),
        fixer: [timeout(1), fixerOk("round 2 fix")],
        rechecks: [
          {
            ranOk: true,
            floorDelta: buildFloor(),
            floorChecks: [buildCheck(["CS9"])],
            floorDetail: "recheck detail (not folded on D12)",
            floorMustFixNote: "recheck note",
          },
          { ranOk: true, floorDelta: passFloor },
        ],
        maxRounds: 3,
        passes: [PASS],
      }),
    ).toMatchSnapshot();
  });

  it("recheck shows a changed failure on the last round: round_cap", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-regression", ["T.a"]) }),
        fixer: [timeout(1)],
        rechecks: [{ ranOk: true, floorDelta: testFloor("test-regression", ["T.b"]) }],
        maxRounds: 1,
      }),
    ).toMatchSnapshot();
  });

  it("recheck throws: logged, error stop", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        fixer: [timeout(1)],
        rechecks: ["throw"],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("recheck inconclusive (ranOk false): error stop", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        fixer: [timeout(1)],
        rechecks: [{ ranOk: false }],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("recheck floor passes (no engineering_floor identity): error stop", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("no-tests-executed") }),
        fixer: [timeout(1)],
        rechecks: [{ ranOk: true, floorDelta: passFloor }],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("cheap recheck disabled by env: error stop", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        env: { MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK: "0" },
        fixer: [timeout(1)],
        rechecks: [{ ranOk: true, floorDelta: buildFloor() }],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("no runFloorRecheck: error stop", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        fixer: [timeout(1)],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("deadline spent between the between-check and the recheck gate: error stop", async () => {
    // tick 2: the between-check reads t, the recheck gate reads t+2 — past the 7ms window.
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        fixer: [timeout(1)],
        rechecks: [{ ranOk: true, floorDelta: buildFloor() }],
        tick: 2,
        maxTotalMs: 7,
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });
});

describe("verify-fix-loop golden: D2 cheap re-check after a fixer", () => {
  it("build still broken the same way: cheap round, no_progress", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor(), floorChecks: [buildCheck(["CS1"])] }),
        rechecks: [
          {
            ranOk: true,
            floorDelta: buildFloor(),
            floorChecks: [buildCheck(["CS1"])],
            floorDetail: "fresh detail",
            floorMustFixNote: "fresh note",
          },
        ],
        maxRounds: 3,
      }),
    ).toMatchSnapshot();
  });

  it("changed failure each round: cheap rounds to the round cap", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: testFloor("test-unattributable") }),
        fixer: [fixerOk("r1"), fixerOk("   ")],
        rechecks: [
          { ranOk: true, floorDelta: testFloor("test-absolute-no-baseline", ["T.z", "T.y"]) },
          { ranOk: true, floorDelta: testFloor("no-tests-executed") },
        ],
        maxRounds: 2,
      }),
    ).toMatchSnapshot();
  });

  it("floor now green: falls through to a full pass that passes", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor(), floorChecks: [buildCheck(["CS1"])] }),
        rechecks: [{ ranOk: true, floorDelta: passFloor, floorDetail: "green" }],
        maxRounds: 2,
        passes: [PASS],
      }),
    ).toMatchSnapshot();
  });

  it("recheck throws: logged, falls through to a full pass", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        rechecks: ["throw"],
        maxRounds: 2,
        passes: [PASS],
      }),
    ).toMatchSnapshot();
  });

  it("recheck inconclusive: falls through to a full pass; same failure -> no_progress", async () => {
    const fail = outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() });
    expect(
      await record({ initial: fail, rechecks: [{ ranOk: false }], maxRounds: 2, passes: [fail] }),
    ).toMatchSnapshot();
  });

  it("cheap round then the deadline trips before round 2", async () => {
    expect(
      await record({
        initial: outcome({ verifyVerdict: "FAIL", floorDelta: buildFloor() }),
        rechecks: [
          { ranOk: true, floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "unattributable" }) },
        ],
        advanceOnRecheck: 10_000,
        maxTotalMs: 5000,
        maxRounds: 3,
      }),
    ).toMatchSnapshot();
  });
});

// ── pure tables ─────────────────────────────────────────────────────────────

// Added after the state commit (9103f3a9) exposed a gap: no scenario folded a cheap
// re-check into an outcome a FULL pass had already replaced, so a fold that spread the
// initial outcome instead of the current one stayed green. Recorded on the unsplit
// verify-fix-loop.ts (b3fc653d) like every other golden.
describe("verify-fix-loop golden: a cheap fold after a full pass", () => {
  const initial = outcome({
    verifyVerdict: "FAIL",
    verifyResult: { success: false, output: "initial pass output" },
    floorDelta: testFloor("test-regression", ["T.a"]),
    floorDetail: "initial detail",
  });
  const second = outcome({
    verifyVerdict: "UNKNOWN",
    verifyResult: { success: false, output: "second pass output" },
    recipeFromVerify: recipe({ coverage: 70 }),
    floorDelta: testFloor("test-regression", ["T.b"]),
    floorDetail: "second detail",
    floorMustFixNote: "second note",
  });

  it("D2 fold in round 2 keeps the full pass's fields", async () => {
    expect(
      await record({
        initial,
        fixer: [fixerOk("r1"), fixerOk("r2")],
        rechecks: [{ ranOk: false }, { ranOk: true, floorDelta: testFloor("test-regression", ["T.c"]) }],
        maxRounds: 2,
        passes: [second],
      }),
    ).toMatchSnapshot();
  });

  it("D12 fold in round 2 keeps the full pass's fields", async () => {
    expect(
      await record({
        initial,
        fixer: [fixerOk("r1"), timeout(2)],
        rechecks: [{ ranOk: false }, { ranOk: true, floorDelta: testFloor("test-regression", ["T.c"]) }],
        maxRounds: 2,
        passes: [second],
      }),
    ).toMatchSnapshot();
  });
});

describe("verify-fix-loop golden: pure decisions", () => {
  it("trigger / identity / key / eligibility table", () => {
    const cases: Array<[string, Parameters<typeof computeVerifyFixTrigger>[0]]> = [
      [
        "build run-introduced",
        {
          verifyVerdict: "FAIL",
          floorDelta: buildFloor(),
          floorChecks: [buildCheck(["B", "A"])],
          recipe: recipe(),
          verifyOutput: "x",
        },
      ],
      [
        "build no matching check",
        {
          verifyVerdict: "FAIL",
          floorDelta: buildFloor(),
          floorChecks: [buildCheck(["A"], { command: "other" })],
          recipe: recipe(),
          verifyOutput: "x",
        },
      ],
      [
        "build unattributable",
        {
          verifyVerdict: "FAIL",
          floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "unattributable" }),
          recipe: recipe(),
          verifyOutput: "",
        },
      ],
      [
        "build pre-existing",
        {
          verifyVerdict: "FAIL",
          floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "pre-existing" }),
          recipe: recipe(),
          verifyOutput: "x",
        },
      ],
      [
        "build pre-existing + violation",
        {
          verifyVerdict: "PASS",
          floorDelta: buildFloor({ buildAlreadyBroken: true, buildAttribution: "pre-existing" }),
          recipe: recipe(),
          verifyOutput: "",
          structureCheck: violation,
        },
      ],
      [
        "no tests executed",
        { verifyVerdict: "PASS", floorDelta: testFloor("no-tests-executed"), recipe: recipe(), verifyOutput: "" },
      ],
      [
        "test regression",
        {
          verifyVerdict: "FAIL",
          floorDelta: testFloor("test-regression", ["z", "a"]),
          recipe: recipe(),
          verifyOutput: "",
        },
      ],
      [
        "test unattributable",
        { verifyVerdict: "FAIL", floorDelta: testFloor("test-unattributable"), recipe: recipe(), verifyOutput: "" },
      ],
      [
        "test absolute",
        {
          verifyVerdict: "FAIL",
          floorDelta: testFloor("test-absolute-no-baseline", ["q", "b"]),
          recipe: recipe(),
          verifyOutput: "",
        },
      ],
      [
        "gate could not run",
        { verifyVerdict: "FAIL", floorDelta: testFloor("gate-could-not-run"), recipe: recipe(), verifyOutput: "x" },
      ],
      [
        "gate could not run + violation",
        {
          verifyVerdict: "FAIL",
          floorDelta: testFloor("gate-could-not-run"),
          recipe: recipe(),
          verifyOutput: "x",
          structureCheck: violation,
        },
      ],
      [
        "infra FAIL with output",
        { verifyVerdict: "FAIL", floorDelta: testFloor("infra"), recipe: recipe(), verifyOutput: "spawn ENOENT" },
      ],
      ["infra PASS", { verifyVerdict: "PASS", floorDelta: testFloor("infra"), recipe: recipe(), verifyOutput: "" }],
      [
        "violation only, floor pass",
        { verifyVerdict: "PASS", floorDelta: passFloor, recipe: recipe(), verifyOutput: "", structureCheck: violation },
      ],
      [
        "test regression + violation",
        {
          verifyVerdict: "FAIL",
          floorDelta: testFloor("test-regression", ["t"]),
          recipe: recipe(),
          verifyOutput: "",
          structureCheck: violation,
        },
      ],
      [
        "error status registration is not a violation",
        {
          verifyVerdict: "PASS",
          recipe: recipe(),
          verifyOutput: "",
          structureCheck: { ...noViolation, error: "git failed" },
        },
      ],
      [
        "measured zero",
        { verifyVerdict: "PASS", recipe: recipe({ coverage: 0, coverageSource: "measured" }), verifyOutput: "" },
      ],
      [
        "asserted zero",
        { verifyVerdict: "PASS", recipe: recipe({ coverage: 0, coverageSource: "model-asserted" }), verifyOutput: "" },
      ],
      [
        "measured zero no tests",
        {
          verifyVerdict: "PASS",
          recipe: recipe({ coverage: 0, coverageSource: "measured", testCommands: [] }),
          verifyOutput: "",
        },
      ],
      [
        "null recipe FAIL",
        {
          verifyVerdict: "FAIL",
          recipe: null,
          verifyOutput: "error TS2304 and error NU1101",
          floorChecks: [testCheck(["S.x"])],
        },
      ],
      ["UNKNOWN prose", { verifyVerdict: "UNKNOWN", recipe: recipe(), verifyOutput: "unclear" }],
      ["ERROR verdict", { verifyVerdict: "ERROR", recipe: recipe(), verifyOutput: "boom" }],
      [
        "fail without a failure kind",
        { verifyVerdict: "FAIL", floorDelta: testFloor(undefined), recipe: recipe(), verifyOutput: "x" },
      ],
      ["PASS clean", { verifyVerdict: "PASS", floorDelta: passFloor, recipe: recipe(), verifyOutput: "ok" }],
    ];
    const lines = cases.map(([name, input]) => {
      const trig = computeVerifyFixTrigger(input);
      const id = deriveFailureIdentity(input);
      return [
        name,
        `  trigger ${JSON.stringify(trig)}`,
        `  identity ${JSON.stringify(id)}`,
        `  key ${computeFailureKey(id)} undecidable=${isFailureKeyUndecidable(id)} cheap=${isCheapRecheckEligible(id)}`,
      ].join("\n");
    });
    expect(lines.join("\n")).toMatchSnapshot();
  });

  it("config readers and timeout classifier", () => {
    const out: string[] = [];
    const read = () =>
      `rounds=${getVerifyFixRoundLimit()} deadline=${getVerifyFixDeadlineMs()} fixer=${getVerifyFixFixerDeadlineMs()} cheap=${isCheapRecheckEnabled()}`;
    out.push(`unset ${read()}`);
    for (const v of ["", " ", "3", "0", "1.5", "-1", "abc", "1e3"]) {
      process.env.MUONROI_IDEAL_VERIFY_FIX_ROUNDS = v;
      process.env.MUONROI_IDEAL_VERIFY_FIX_DEADLINE_MS = v;
      process.env.MUONROI_IDEAL_VERIFY_FIX_FIXER_MS = v;
      process.env.MUONROI_IDEAL_VERIFY_FIX_CHEAP_RECHECK = v;
      out.push(`${JSON.stringify(v)} ${read()}`);
    }
    out.push(...errors.map((e) => `error ${e}`));
    for (const e of [
      undefined,
      "",
      "x exceeded 10ms deadline (timeout)",
      "x exceeded 10ms deadline (timeout); observed 2",
      "flaky timeout test",
      "exceeded ms deadline (timeout)",
    ]) {
      out.push(`timeout ${JSON.stringify(e)} -> ${isFixerTimeoutFailure(e)}`);
    }
    expect(out.join("\n")).toMatchSnapshot();
  });

  it("fixer prompt", () => {
    const id = {
      failedCondition: "engineering_floor" as const,
      reason: "build_run_introduced",
      errorSet: ["CS1", "CS2"],
    };
    const longTask = `[t9] ${"w".repeat(400)}`;
    const p1 = buildFixPrompt({
      sprintN: 2,
      round: 1,
      identity: id,
      verifyTail: `${"h".repeat(7000)}TAIL`,
      mustFix: "Fix CS1.",
      openTasks: ["[t1] a", longTask],
      planSynthesis: `${"P".repeat(6100)}`,
    });
    const p2 = buildFixPrompt({
      sprintN: 2,
      round: 2,
      identity: { ...id, failedCondition: "verify_verdict", reason: "FAIL", errorSet: [] },
      verifyTail: "short",
      openTasks: [],
      planSynthesis: "plan",
    });
    expect(`${p1}\n=====\n${p2}`).toMatchSnapshot();
  });
});
