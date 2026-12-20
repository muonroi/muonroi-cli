/**
 * src/product-loop/verify-fix-types.ts
 *
 * The verify-fix loop's data contracts: the verify+floor pass and floor
 * re-check outcomes it consumes, the round records and result it produces, and
 * its caller-supplied args. Types only. Split out of `verify-fix-loop.ts` (plan:
 * docs/superpowers/plans/2026-12-20-verify-fix-loop-split.md).
 */

import type { StreamChunk, TaskRequest, ToolResult, VerifyRecipe } from "../types/index.js";
import type { ProjectRegistrationCheckResult } from "./project-registration-check.js";
import type { FloorDelta } from "./verify-baseline.js";
import type { FailureIdentity } from "./verify-fix-identity.js";
import type { VerifyFixSkipReason } from "./verify-fix-trigger.js";
import type { FloorCheck } from "./verify-floor.js";
import type { VerifyVerdict } from "./verify-result.js";

/**
 * D2 — one deterministic-floor-only re-check, run before paying for a full
 * verify pass. Deliberately a plain `Promise`, not a generator: unlike
 * `runVerifyPass` it has no sub-agent phase to stream progress chunks for,
 * only the floor's own (already-logged) command output.
 */
export interface FloorRecheckOutcome {
  /**
   * False when the floor itself produced no evidence this round (spawn
   * failure, or genuinely no commands to run) — treated as inconclusive, so
   * the loop falls through to a full pass rather than guessing.
   */
  ranOk: boolean;
  floorDelta?: FloorDelta;
  floorChecks?: FloorCheck[];
  /** See `VerifyPassOutcome.floorDetail` — folded into `cur` alongside the checks. */
  floorDetail?: string;
  floorMustFixNote?: string;
}

/**
 * One verify+floor pass's outcome — the exact shape Step 5 already produces.
 * `floorChecks` is the floor's raw per-command evidence (needed to pull a
 * build failure's `errorSet` for the failure key; `FloorDelta` itself does not
 * carry it). `recipeFromVerify` mirrors sprint-runner's own naming.
 */
export interface VerifyPassOutcome {
  verifyResult: ToolResult;
  verifyVerdict: VerifyVerdict;
  recipeFromVerify: VerifyRecipe | null;
  floorDelta?: FloorDelta;
  floorChecks?: FloorCheck[];
  /**
   * The floor's own formatted per-command record for this pass (`- [build] … →
   * OK (Nms)`, `Rule applied: …`), carried so the sprint artifact can preserve
   * the MEASUREMENT independently of the verdict. Not read by any decision in
   * the fix loop — a record, not a signal.
   */
  floorDetail?: string;
  floorMustFixNote?: string;
  /**
   * S6 — `project-registration-check.ts`'s result for this pass: whether a
   * newly created project manifest is registered in its ecosystem's solution/
   * workspace index. Independent of `floorDelta` — a repo's own build/test
   * gates can PASS while a new project sits outside the solution entirely
   * (invisible to `dotnet test`, not a build/test failure at all). See
   * `computeVerifyFixTrigger`'s `structureCheck` handling (verify-fix-trigger.ts).
   */
  structureCheck?: ProjectRegistrationCheckResult;
}

export type VerifyFixStopReason =
  | "not_triggered"
  | "disabled"
  | "pass"
  | "no_progress"
  | "round_cap"
  | "error"
  | "aborted"
  | "deadline";

export interface VerifyFixRoundRecord {
  round: number;
  failureKeyBefore: string;
  fixerRan: boolean;
  fixerSuccess?: boolean;
  /** Bounded to `MAX_SUMMARY_CHARS` — the fixer's own output/error text, never invented. */
  fixerSummary?: string;
  verifyVerdictAfter: VerifyVerdict;
  failureKeyAfter: string;
  /**
   * True when this round's post-fix failure key came from the `verify_verdict`
   * fallback with an EMPTY errorSet (`isFailureKeyUndecidable`) — the key
   * cannot prove "the same failure recurred", so a repeat of it was NOT
   * treated as no-progress this round. Absent (never `false`) on every other
   * round — only the undecidable case is worth recording.
   */
  noProgressUndecidable?: boolean;
  /**
   * D2 — `"cheap"` when this round only re-ran the deterministic floor (no
   * verify sub-agent turn); `"full"` when the complete verify pass ran
   * (today's only behaviour pre-D2, and still the default for every path
   * that isn't the new cheap branch — an error/abort/deadline round never
   * attempted the cheap path either, so it is recorded `"full"` too).
   * Optional so an older on-disk record (written before this field existed)
   * still round-trips unchanged.
   */
  passKind?: "cheap" | "full";
  /**
   * D2 — wall-clock ms this round's fixer dispatch plus its re-check (cheap
   * floor-only, or the full verify pass) took, measured with the loop's own
   * `nowFn` (real `Date.now` in production, injectable in tests). Optional
   * for the same round-trip reason as `passKind`.
   */
  roundElapsedMs?: number;
}

export interface VerifyFixLoopResult {
  /** False only when the round cap resolved to 0 (the loop was opted out of). */
  enabled: boolean;
  /** True once `computeVerifyFixTrigger` decided this sprint's failure was fixable. */
  triggered: boolean;
  skippedReason?: VerifyFixSkipReason;
  rounds: VerifyFixRoundRecord[];
  stopReason: VerifyFixStopReason;
  /** The final verify+floor outcome — PASS after a fix, or the last FAIL/UNKNOWN reached. */
  final: VerifyPassOutcome;
}

export interface RunVerifyFixLoopArgs {
  sprintN: number;
  /** The plan text handed to the fixer for reference — never re-planned, only fixed against. */
  planSynthesis: string;
  /** Titles/ids of sprint tasks not yet marked done, for fixer context. May be empty. */
  openTasks: string[];
  fixModelId: string;
  runIsolatedTask?: (req: TaskRequest) => Promise<ToolResult>;
  /** Step 5's own first verify+floor outcome — the loop's starting point. */
  initial: VerifyPassOutcome;
  /**
   * Step 5's OWN verify+floor generator, called again for each re-verify round.
   * `roundLabel` is passed through only for phase/event labelling; the logic
   * inside is identical on every call — this is what keeps the loop from
   * forking the verification logic.
   */
  runVerifyPass: (roundLabel: string) => AsyncGenerator<StreamChunk, VerifyPassOutcome, unknown>;
  /** Test-only override for `getVerifyFixRoundLimit()`. */
  maxRounds?: number;
  /** Test-only override for `getVerifyFixDeadlineMs()`. */
  maxTotalMs?: number;
  /** D9 — test-only override for `getVerifyFixFixerDeadlineMs()`, the
   * fixer's own dedicated (smaller) per-call budget. */
  maxFixerMs?: number;
  /** Test-only clock injection. Defaults to `Date.now`. */
  nowFn?: () => number;
  /**
   * Checked before each round and between the fixer and the re-verify; an
   * already-aborted signal stops the loop immediately. This is the sprint's
   * REAL production abort signal (`this.abortController.signal` in
   * `orchestrator.ts`, threaded through `DriverContext.abortSignal` —
   * `product-loop/types.ts`), not a new mechanism: it is what already stops a
   * pending `ctx.runIsolatedTask` call and the top-level `/ideal` generator;
   * this loop just gets to check it synchronously between its own awaits too.
   */
  abortSignal?: AbortSignal;
  /**
   * Called synchronously right before a round's fixer is dispatched. The
   * caller (`sprint-runner.ts`) uses this to emit its own `sprint-stage`
   * harness event (`stage: "implementation"` — the fixer is editing code,
   * the same class of work as the sprint's main implementation stage; no new
   * stage kind was added for this) without the loop needing to know about
   * `ctx`/`__muonroiAgentRuntime`.
   */
  onRoundStart?: (round: number) => void;
  /**
   * D2 — the cheap deterministic re-check, run after the fixer and BEFORE
   * `runVerifyPass` when `isCheapRecheckEligible` says the round's failure is
   * one the floor alone can speak to. The caller (`sprint-runner.ts`) wires
   * this to the SAME floor invocation `runVerifyPass` uses internally
   * (`runDeterministicFloorOnly`) — one function, two callers, never a
   * forked copy. Absent → every round runs a full pass, today's behaviour.
   *
   * D12 — also the callback a fixer TIMEOUT re-checks with, before giving up
   * on the round. Same eligibility rule, same callback, same "absent → no
   * change from before D12/D2" fallback.
   */
  runFloorRecheck?: (roundLabel: string) => Promise<FloorRecheckOutcome>;
}

/**
 * The loop's multi-writer state, created once by `runVerifyFixLoop` and shared
 * by reference with every round step: the current verify+floor outcome (folded
 * by a cheap re-check, replaced by a full pass), the last decidable failure key
 * (the no-progress comparison), the stop reason so far, and the round records.
 */
export interface VerifyFixLoopState {
  cur: VerifyPassOutcome;
  rounds: VerifyFixRoundRecord[];
  previousKey: string;
  stopReason: VerifyFixStopReason;
}

/** `RunVerifyFixLoopArgs` once the driver has checked a fixer can be dispatched. */
export type FixCapableArgs = RunVerifyFixLoopArgs & Required<Pick<RunVerifyFixLoopArgs, "runIsolatedTask">>;

/** The run inputs every round step reads, built once by `runVerifyFixLoop` (read-only). */
export interface VerifyFixLoopEnv {
  args: FixCapableArgs;
  limit: number;
  fixerDeadlineMs: number;
  now: () => number;
  /** The driver's own closure: reads the clock on every call. */
  deadlineExceeded: () => boolean;
}

/** One round's fixed inputs, taken by the driver before the fixer runs. */
export interface VerifyFixRoundContext {
  round: number;
  roundClockStart: number;
  identityBefore: FailureIdentity;
  keyBefore: string;
}

/** `dispatchFixRound`: the fixer's result, or stop (the round is already recorded). */
export type FixDispatchOutcome = { kind: "stop" } | { kind: "dispatched"; fixResult: ToolResult };

/** What a round step tells the driver: stop the loop, start the next round, or go on with this one. */
export type VerifyFixStepOutcome = { kind: "stop" } | { kind: "next-round" } | { kind: "fall-through" };
