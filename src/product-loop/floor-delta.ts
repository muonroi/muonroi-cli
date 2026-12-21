/** Attribute floor failures and compute the delta against an accepted baseline. */
import { createHash } from "node:crypto";
import type {
  BaselineRule,
  BuildAttribution,
  FloorCheckLike,
  FloorDelta,
  LoadedBaseline,
  VerifyBaseline,
} from "./verify-baseline.js";

/**
 * May this check's failure be waved through as inherited?
 *
 * The single predicate behind both "keep running the remaining gates" and "this
 * check does not fail the floor". Having one definition is the point: two copies
 * would drift, and the drift would silently reinstate the absolute gate (or
 * silently open it) depending on which copy won.
 *
 * A failure is tolerated ONLY when all four hold: it is a test command, it ran
 * to completion (no spawn error, no timeout, tests actually executed), its
 * failures are attributable to named tests, and EVERY one of those names was
 * already failing at baseline.
 */
export function isToleratedTestFailure(c: FloorCheckLike, baseline: VerifyBaseline | null): boolean {
  if (c.ok) return true;
  if (c.kind !== "test") return false;
  // A gate that could not RUN produced no evidence about the code, so no
  // baseline can excuse it — even though `failingTests` being empty already
  // stops it below, stating it here keeps the two guards from drifting.
  if (c.spawnError || c.timedOut || c.noTests || c.couldNotRun) return false;
  if (!baseline) return false;
  const ids = c.failingTests ?? [];
  if (ids.length === 0) return false;
  const known = new Set(baseline.failingTests);
  return ids.every((id) => known.has(id));
}

const MAX_DIRTY_FILES = 500;
/** Bound on the normalized tail stored as `failureSignature` — a few screens of output, not a log dump. */
const FAILURE_SIGNATURE_MAX_CHARS = 2000;

const WIN_ABS_PATH_RE = /[A-Za-z]:\\(?:[^\s\\"]+\\)*[^\s\\"]+/g;
const POSIX_ABS_PATH_RE = /(?<![\w.-])\/(?:[\w.-]+\/)+[\w.-]+/g;
const TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const ELAPSED_RE = /\b\d+(?:\.\d+)?\s?(?:ms|s)\b/gi;

/**
 * Strip absolute paths, timestamps and elapsed-time numbers from a command's
 * output so two captures of the SAME failure in DIFFERENT working trees (or at
 * different moments) compare equal. Used for both `failureSignature` and
 * `errorSet` — an un-normalized path or timestamp would make every capture look
 * unique, defeating the whole comparison.
 */
export function normalizeFailureText(text: string): string {
  return text
    .replace(WIN_ABS_PATH_RE, "<path>")
    .replace(POSIX_ABS_PATH_RE, "<path>")
    .replace(TIMESTAMP_RE, "<timestamp>")
    .replace(ELAPSED_RE, "<elapsed>");
}

/** Bounded, normalized tail — the human-readable evidence stored alongside `errorSet`. */
export function buildFailureSignature(rawOutput: string): string {
  const normalized = normalizeFailureText(rawOutput);
  if (normalized.length <= FAILURE_SIGNATURE_MAX_CHARS) return normalized;
  return `…(truncated ${normalized.length - FAILURE_SIGNATURE_MAX_CHARS} chars)…\n${normalized.slice(-FAILURE_SIGNATURE_MAX_CHARS)}`;
}

/**
 * Recognisable build/typecheck error codes: NuGet (`NU####`), C# compiler
 * (`CS####`), TypeScript (`TS####`), MSBuild (`MSB####`). Matches the evidence
 * in run `mu54vrme4c87` (`NU1107`) plus the codes this repo's own gates emit.
 */
const ERROR_CODE_RE = /\berror\s+((?:NU|CS|TS|MSB)\d{3,6})\b/i;

/**
 * The set of error identities in a command's FULL output: one normalized line
 * per recognisable error code, deduplicated. A bare code (`NU1107`) is NOT
 * enough on its own — the SAME code can name a conflict on a DIFFERENT package
 * (the evidence's exact shape), so the whole normalized line is kept as the
 * identity, not just the code.
 */
export function extractErrorSet(rawOutput: string): string[] {
  const normalized = normalizeFailureText(rawOutput);
  const set = new Set<string>();
  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line && ERROR_CODE_RE.test(line)) set.add(line);
  }
  return [...set].sort();
}

/** Bound + normalize the dirty-file list captured at baseline time. */
export function boundDirtyFiles(paths: string[]): string[] {
  return [...new Set(paths.map((p) => p.trim()).filter(Boolean))].sort().slice(0, MAX_DIRTY_FILES);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Does `text` name any file in `files` by its basename? Best-effort, substring match. */
function mentionsChangedFile(text: string, files: string[] | null): boolean {
  if (!text || !files || files.length === 0) return false;
  const lower = text.toLowerCase();
  return files.some((f) => {
    const base = f.split(/[\\/]/).pop()?.trim();
    return !!base && lower.includes(base.toLowerCase());
  });
}

/**
 * Decide WHO is responsible for a build/typecheck failure that was ALSO red at
 * baseline. Only called when `buildAlreadyBroken` is true (there is a baseline,
 * and it already had `buildOk === false`) — see `BuildAttribution` for what each
 * outcome means and the evidence that motivated a 3-way split instead of the old
 * binary "always pre-existing".
 *
 * `changedFilesSinceBaseline` is precomputed by the caller (verify-floor.ts,
 * which owns all git IO) as the files that differ from the baseline commit,
 * MINUS the files the baseline itself already recorded as dirty — i.e. files
 * this run itself touched, not ones that were already dirty before it started.
 */
export function attributeBuildFailure(
  current: FloorCheckLike,
  baseline: VerifyBaseline,
  changedFilesSinceBaseline: string[] | null,
): BuildAttribution {
  // A baseline captured on a confirmed-clean tree is unambiguously the
  // project's own state — nothing dirty could have laundered a run's damage
  // into it.
  if (baseline.gitDirty === false) return "pre-existing";

  const baselineBuildResult = baseline.results.find((r) => r.kind === "build" && !r.ok);
  const baselineErrorSet = baselineBuildResult?.errorSet;
  const currentErrorSet = current.errorSet ?? [];

  if (Array.isArray(baselineErrorSet)) {
    const known = new Set(baselineErrorSet);
    const hasNewError = currentErrorSet.some((id) => !known.has(id));
    return hasNewError ? "run-introduced" : "pre-existing";
  }

  // No stored signature to compare against — every baseline written before
  // these fields existed lands here, and so does one whose build output never
  // matched a recognisable error code. The code/line rule cannot apply, but a
  // named run-changed file is still decisive.
  return mentionsChangedFile(current.outputTail ?? "", changedFilesSinceBaseline) ? "run-introduced" : "unattributable";
}

/**
 * One line telling the NEXT sprint it must fix a build break the floor could
 * not excuse — `run-introduced` and `unattributable` builds, never
 * `pre-existing` ones (those are genuinely not this run's doing). Returns null
 * for every other failure kind, including a build the run plainly broke
 * (`buildAlreadyBroken === false`) — that case already reaches the next sprint
 * through the ordinary FAIL feedback path and needs no separate carry-over.
 */
export function describeBuildMustFix(delta: FloorDelta): string | null {
  if (delta.failureKind !== "build-failed" || !delta.buildAlreadyBroken) return null;
  if (delta.buildAttribution !== "run-introduced" && delta.buildAttribution !== "unattributable") return null;
  const command = delta.failedCommand ? ` \`${delta.failedCommand}\`` : "";
  const why =
    delta.buildAttribution === "run-introduced"
      ? "this run introduced its own break on top of an already-red baseline"
      : "the baseline was already red and there is not enough evidence to rule this run out";
  return `Build gate${command} is still failing — ${why}. Fix it before the next sprint can be verified.`;
}

/**
 * Decide the floor's verdict from the executed checks and (optionally) a baseline.
 *
 * Ordering is deliberate:
 *
 *  1. Build/typecheck failures ALWAYS fail. A broken build makes every test
 *     result unattributable, so there is no delta to compute. The verdict is the
 *     same either way; only the SENTENCE changes, because "you broke the build"
 *     and "the build was already broken before you started" call for different
 *     human responses.
 *  2. Infrastructure failures (spawn error, timeout) always fail — no evidence.
 *  3. Zero executed tests always fails, baseline or not: absence of evidence is
 *     not evidence of correctness (see `detectNoTestsExecuted`).
 *  4. Only then is the test delta consulted.
 *
 * `changedFilesSinceBaseline` is optional and used only to attribute a build
 * failure that was ALSO red at baseline (see `attributeBuildFailure`); every
 * existing call site that omits it keeps its previous behaviour.
 */
export function computeFloorDelta(
  checks: FloorCheckLike[],
  loaded: LoadedBaseline,
  changedFilesSinceBaseline?: string[] | null,
): FloorDelta {
  const baseline = loaded.baseline;
  const rule: BaselineRule = baseline ? "delta" : "absolute";
  const baselineInfo = baseline
    ? {
        runId: baseline.runId,
        capturedAtUtc: baseline.capturedAtUtc,
        gitCommit: baseline.gitCommit,
        failingCount: baseline.failingTests.length,
      }
    : undefined;

  const base = {
    newlyFailing: [] as string[],
    preExisting: [] as string[],
    fixed: [] as string[],
    buildAlreadyBroken: false,
    rule,
    baselineInfo,
    rejectReason: baseline ? undefined : loaded.reason,
    rejectDetail: baseline ? undefined : loaded.reasonDetail,
    baselineSource: baseline ? loaded.source : undefined,
    // Reported whether the verdict passed or failed: a clobbered readable copy
    // is the user's problem to fix either way, and on a PASS it is the only
    // place they would ever learn about it.
    tamper: loaded.tamper,
    runIdVerified: loaded.runIdVerified === true,
  };

  const baselineFailing = new Set(baseline?.failingTests ?? []);
  const currentFailing = new Set<string>();
  for (const c of checks) {
    if (c.kind !== "test") continue;
    for (const id of c.failingTests ?? []) currentFailing.add(id);
  }

  const preExisting = [...currentFailing].filter((id) => baselineFailing.has(id)).sort();
  const newlyFailing = [...currentFailing].filter((id) => !baselineFailing.has(id)).sort();
  const fixed = [...baselineFailing].filter((id) => !currentFailing.has(id)).sort();

  for (const c of checks) {
    if (isToleratedTestFailure(c, baseline)) continue;

    if (c.spawnError || c.timedOut) {
      return { ...base, verdict: "fail", failureKind: "infra", failedCommand: c.command, preExisting, fixed };
    }

    // BEFORE the build and test branches, and for both tiers. A gate whose
    // launcher, module or script is absent said nothing about the code: naming
    // it `build-failed` would accuse this run of breaking a build it never
    // compiled, and naming it a test failure would accuse the project's tests of
    // a missing dependency. Still `verdict: "fail"` — an un-runnable gate has no
    // evidence, so it must never open the floor — only the CAUSE changes.
    if (c.couldNotRun) {
      return {
        ...base,
        verdict: "fail",
        failureKind: "gate-could-not-run",
        failedCommand: c.command,
        preExisting,
        fixed,
      };
    }

    if (c.kind === "build") {
      const buildAlreadyBroken = baseline ? baseline.buildOk === false : false;
      return {
        ...base,
        verdict: "fail",
        failureKind: "build-failed",
        failedCommand: c.command,
        buildAlreadyBroken,
        buildAttribution:
          buildAlreadyBroken && baseline
            ? attributeBuildFailure(c, baseline, changedFilesSinceBaseline ?? null)
            : undefined,
        preExisting,
        fixed,
      };
    }

    if (c.noTests) {
      return {
        ...base,
        verdict: "fail",
        failureKind: "no-tests-executed",
        failedCommand: c.command,
        preExisting,
        fixed,
      };
    }

    // A failing test command with no baseline: the absolute rule applies.
    if (!baseline) {
      return {
        ...base,
        verdict: "fail",
        failureKind: "test-absolute-no-baseline",
        failedCommand: c.command,
        newlyFailing: (c.failingTests ?? []).slice().sort(),
        preExisting,
        fixed,
      };
    }

    // A failing test command whose failures could not be attributed to named
    // tests cannot be excused by ANY baseline — we would be guessing.
    if ((c.failingTests ?? []).length === 0) {
      return {
        ...base,
        verdict: "fail",
        failureKind: "test-unattributable",
        failedCommand: c.command,
        preExisting,
        fixed,
      };
    }

    // isToleratedTestFailure already excluded the inherited-only case, so any
    // attributable test failure reaching here contains at least one new name.
    return {
      ...base,
      verdict: "fail",
      failureKind: "test-regression",
      failedCommand: c.command,
      newlyFailing,
      preExisting,
      fixed,
    };
  }

  return { ...base, verdict: "pass", newlyFailing, preExisting, fixed };
}
