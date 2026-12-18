import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { SprintAdherenceRecord } from "../flow/run-artifacts.js";
import { runGitSpawn } from "../utils/git-spawn.js";
import { logger } from "../utils/logger.js";
import type { AdherenceVerdict, TaskVerdict } from "./plan-adherence-review.js";
import { boundDeviations } from "./plan-adherence-review.js";
import { extractPlanTargetPaths } from "./plan-target-paths.js";
import type { SprintPlanArtifact } from "./sprint-plan-artifact.js";

/** Path to the persisted per-sprint plan synthesis (Wave 2). @internal */
export function sprintPlanPath(runDir: string, sprintN: number): string {
  return path.join(runDir, `sprint-${sprintN}-plan.md`);
}

/**
 * Wave 2: read a persisted sprint plan if present. Returns "" when absent or on
 * read error (caller then runs the planning council). Never throws.
 *
 * The planning council is non-deterministic — re-running it on a resumed/retried
 * sprint produces a different design AND a different target folder, which is why
 * the impl turn was observed re-scaffolding in a new location each run. Reusing
 * the persisted plan makes per-sprint planning idempotent so the same target
 * files are continued across resume.
 */
export async function readPersistedSprintPlan(planPath: string): Promise<string> {
  try {
    if (!existsSync(planPath)) return "";
    return (await readFile(planPath, "utf8")).trim();
  } catch (err) {
    console.error(`[sprint-runner] readPersistedSprintPlan failed for ${planPath}: ${(err as Error).message}`);
    return "";
  }
}

/** Wave 2: persist a sprint plan synthesis for idempotent resume. Never throws. */
export async function persistSprintPlan(planPath: string, synthesis: string): Promise<void> {
  if (!synthesis.trim()) return;
  try {
    await writeFile(planPath, synthesis, "utf8");
  } catch (err) {
    console.error(`[sprint-runner] persistSprintPlan failed for ${planPath}: ${(err as Error).message}`);
  }
}

/**
 * Wave 3: plan-named target file paths that ALREADY EXIST on disk, so the impl
 * turn continues them rather than re-scaffolding in a new location. Empty on a
 * greenfield sprint (files don't exist yet) → no injection.
 */
export async function detectExistingPlanTargets(planSynthesis: string, cwd: string, cap = 20): Promise<string[]> {
  const existing: string[] = [];
  for (const t of extractPlanTargetPaths(planSynthesis)) {
    if (existsSync(path.resolve(cwd, t))) existing.push(t);
    if (existing.length >= cap) break;
  }
  return existing;
}

/**
 * Deferral markers a sprint plan uses to flag a target file as intentionally OUT
 * of the current sprint's scope (post-MVP / phase 2 / a later sprint). A plan is
 * free to NAME a file in its folder structure yet explicitly defer building it
 * this sprint — e.g. the sandbox plan named `module-hook.ts` in `folderStructure`
 * but marked its API `[POST-MVP]` / `DEFERRED`. Matched case-insensitively.
 */
const DEFERRAL_MARKER_RE =
  /(deferred|defer\b|post-?mvp|phase\s*2|later sprint|next sprint|out of scope|kh[ôo]ng v[àa]o sprint|not in sprint|not part of this)/i;

/**
 * Plan-named target paths the plan marks as DEFERRED / POST-MVP. A path counts as
 * deferred when a deferral marker sits within `window` lines of the path token —
 * the marker often lives on the sibling `"name"`/`"contract"` line of a JSON
 * `internal_api` entry, not the `"location"` line that carries the path itself.
 * `window` defaults to 1 (immediate neighbours only): a wider window bleeds a
 * marker onto shared enumeration lines (e.g. a `folderStructure` string listing
 * several files at once) and wrongly defers files named beside a deferred one.
 *
 * Only checks FILE tokens (`extractPlanTargetPaths`), same as before D1 —
 * see the module doc on `computeMissingPlanTargets` below for why this
 * deliberately stays files-only rather than also walking
 * `extractPlanTargetDirs`.
 *
 * Best-effort and deliberately conservative: the completeness re-check is a soft
 * nudge (a re-check miss never fails the sprint), so over-excluding a genuinely
 * needed file just defers its detection to the verify gate — far cheaper than the
 * failure mode this prevents, where the re-check spawns a plan-CONTRADICTING
 * repair turn to create a file the plan asked NOT to build this sprint (observed
 * live: run mrq8mesr0389 wedged after the repair turn for a deferred module-hook).
 * Never throws.
 */
export function extractDeferredTargetPaths(planSynthesis: string, window = 1): string[] {
  try {
    const lines = planSynthesis.split(/\r?\n/);
    const markerLine: boolean[] = lines.map((l) => DEFERRAL_MARKER_RE.test(l));
    const deferred = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
      const paths = extractPlanTargetPaths(lines[i]!);
      if (paths.length === 0) continue;
      const lo = Math.max(0, i - window);
      const hi = Math.min(lines.length - 1, i + window);
      let nearMarker = false;
      for (let j = lo; j <= hi && !nearMarker; j++) nearMarker = markerLine[j]!;
      if (nearMarker) for (const p of paths) deferred.add(p);
    }
    return [...deferred];
  } catch (err) {
    console.error(`[sprint-runner] extractDeferredTargetPaths failed: ${(err as Error).message}`);
    return [];
  }
}

/**
 * 4A: plan-named target FILE paths that STILL DO NOT EXIST after the impl
 * turn — i.e. action items the implementer left unaddressed. Drives the
 * post-impl completeness re-check (spend an extra turn ONLY when there is
 * proven-incomplete work, unlike an unconditional reviewer pass). Empty ⇒
 * every named target landed.
 *
 * D1 note — deliberately stays files-only, NOT extended to
 * `extractPlanTargetDirs`, even though `extractPlanTargetPaths` no longer
 * misclassifies a dotted directory (e.g. `src/Acme.Widgets.Tests`) as a
 * file. Measured while building D1: wiring `extractPlanTargetDirs` in here
 * made ANY bare directory mentioned ANYWHERE in the plan's prose — including
 * a directory named only as scope context, e.g. "set up src/Acme.Widgets",
 * never meant as a literal "this empty directory must exist" deliverable —
 * count as a missing target whenever the mocked/real impl turn hadn't
 * separately created it, firing an unwanted extra completeness-recheck turn
 * every time (regression caught by
 * `sprint-plan-artifact-integration.test.ts`'s existing "appends the S3b
 * task checklist" case). That is exactly the false-positive failure mode
 * this function's own docs warn about (a spurious re-check can spawn a
 * plan-CONTRADICTING repair turn), so a bare directory target — dotted or
 * not — is left out of this specific re-check on purpose. A dotted directory
 * genuinely worth verifying still gets checked at the verify gate, and
 * `sprint-plan-artifact.ts`'s `targetDirs` / S3b's `touchedTargets` still
 * track it for observability.
 *
 * Paths the plan explicitly DEFERRED (post-MVP / phase 2) are excluded — the
 * re-check must not force-create files the plan asked NOT to build this sprint.
 */
export async function computeMissingPlanTargets(planSynthesis: string, cwd: string, cap = 20): Promise<string[]> {
  const deferred = new Set(extractDeferredTargetPaths(planSynthesis));
  const missing: string[] = [];
  for (const t of extractPlanTargetPaths(planSynthesis)) {
    if (deferred.has(t)) continue;
    if (!existsSync(path.resolve(cwd, t))) missing.push(t);
    if (missing.length >= cap) break;
  }
  return missing;
}

/**
 * 4A completeness re-check toggle. Default ON; disable with
 * MUONROI_SPRINT_IMPL_RECHECK=0. When on, and the impl turn left plan-named
 * target files missing, ONE focused follow-up turn is spent to finish them.
 */
export function getImplRecheckEnabled(): boolean {
  return process.env.MUONROI_SPRINT_IMPL_RECHECK !== "0";
}

/**
 * Build the `sprints/<n>-adherence.json` record for a plan-adherence review
 * that ran to completion (approved, no-progress stop, or round-cap stop).
 * Pure — kept separate from the write so it is unit-testable without a real
 * filesystem (see `product-loop/__tests__/plan-adherence-artifact.test.ts`).
 */
export function buildAdherenceRecord(args: {
  sprintN: number;
  runId: string;
  reviewModelId: string;
  fixModelId: string;
  verdict: AdherenceVerdict;
  startedAt: string;
  finishedAt?: string;
}): SprintAdherenceRecord {
  return {
    version: 1,
    sprintN: args.sprintN,
    runId: args.runId,
    enabled: true,
    rounds: args.verdict.roundRecords,
    finalVerdict: args.verdict.adherent,
    // Bounded for the PERSISTED record only — `args.verdict.deviations` itself
    // (which the caller folds into `iter.nextFocus`) is left untouched, so
    // next-sprint behaviour never sees a truncated deviation.
    residualDeviations: boundDeviations(args.verdict.deviations),
    stopReason: args.verdict.stopReason,
    reviewModelId: args.reviewModelId,
    fixModelId: args.fixModelId,
    startedAt: args.startedAt,
    finishedAt: args.finishedAt ?? new Date().toISOString(),
    // Slice H — copied through verbatim (already bounded at scan time by
    // `SUPPRESSION_DETAIL_MAX`). Omitted, never defaulted to an empty scan, when
    // the review scanned no diff: absence and "none found" are different facts.
    ...(args.verdict.suppressions ? { suppressions: args.verdict.suppressions } : {}),
  };
}

/**
 * Build the adherence record for a sprint that never ran the review — either
 * `MUONROI_IDEAL_ADHERENCE_REVIEW=0`, no isolated-task capability on this
 * ctx, or an empty plan synthesis. `finalVerdict: true` mirrors the review
 * function's own behaviour when it has nothing to check (vacuously adherent);
 * `enabled: false` is what distinguishes this from an actual approval.
 */
export function buildDisabledAdherenceRecord(args: {
  sprintN: number;
  runId: string;
  startedAt?: string;
}): SprintAdherenceRecord {
  const now = new Date().toISOString();
  return {
    version: 1,
    sprintN: args.sprintN,
    runId: args.runId,
    enabled: false,
    rounds: [],
    finalVerdict: true,
    residualDeviations: [],
    stopReason: "disabled",
    startedAt: args.startedAt ?? now,
    finishedAt: now,
  };
}

/**
 * Build the adherence record for a sprint where the review threw before
 * producing a verdict. The review was attempted (`enabled: true`) but its
 * outcome is unknown, so `finalVerdict: false` and `residualDeviations: []`
 * — nothing to fold into the next sprint's focus, only the error to surface.
 */
export function buildErrorAdherenceRecord(args: {
  sprintN: number;
  runId: string;
  startedAt: string;
  error: unknown;
}): SprintAdherenceRecord {
  return {
    version: 1,
    sprintN: args.sprintN,
    runId: args.runId,
    enabled: true,
    rounds: [],
    finalVerdict: false,
    residualDeviations: [],
    stopReason: "error",
    startedAt: args.startedAt,
    finishedAt: new Date().toISOString(),
    errorMessage: args.error instanceof Error ? args.error.message : String(args.error),
  };
}

/**
 * D10 — the judge's diff summary source. Moved off a bare `spawnSync` (whose
 * spawn-level failures, e.g. `ETIMEDOUT`, set `.error` on the result rather
 * than throwing — so the surrounding try/catch never caught them and an
 * empty `stdout` was reported to the judge as `"(no diff detected)"`,
 * indistinguishable from a genuinely clean diff) onto the shared, resilient
 * `runGitSpawn` helper, whose `ok: false` is never confused with a real empty
 * diff. Pure wrapper around one git call — exported for direct unit testing
 * (mocking `runGitSpawn`) without driving the whole sprint generator.
 */
export function buildJudgeDiffSummary(cwd: string, sprintN: number, runId: string): string {
  const statResult = runGitSpawn(["diff", "--stat", "HEAD"], cwd, "judgeDiffSummary", "sprint-runner");
  if (!statResult.ok) {
    logger.warn(
      "orchestrator",
      `[sprint-runner] judge diff --stat failed for sprint ${sprintN} (run ${runId}): ${statResult.error}`,
      {
        runId,
        sprintN,
        error: statResult.error,
      },
    );
    return "(diff unavailable)";
  }
  return statResult.stdout.slice(0, 4000) || "(no diff detected)";
}

/**
 * S3b — fold the plan-adherence reviewer's per-task verdicts into a
 * `SprintPlanArtifact`: `status` flips to "done" ONLY when the matching
 * `TaskVerdict.done` is true (never from diff-touch alone); `evidence`,
 * `deviation` and `touchedTargets` are copied through for observability. A
 * task the reviewer gave no verdict for this round (its id absent from
 * `taskVerdicts`) is left exactly as it was. `planHash` is untouched — task
 * status is not part of the plan-text staleness key. Pure and unit-testable
 * without a real filesystem.
 */
export function applyTaskVerdictsToPlanArtifact(
  artifact: SprintPlanArtifact,
  taskVerdicts: TaskVerdict[],
): SprintPlanArtifact {
  const verdictById = new Map(taskVerdicts.map((v) => [v.taskId, v]));
  const notes = [...artifact.notes];
  const tasks = artifact.tasks.map((t) => {
    const v = verdictById.get(t.id);
    if (!v) return t;
    if (v.done && v.touchedTargets === false) {
      notes.push(
        `Task ${t.id} was marked done by the plan-adherence reviewer, but its declared target(s) were not touched in the diff.`,
      );
    }
    return {
      ...t,
      status: v.done ? ("done" as const) : ("pending" as const),
      evidence: v.evidence || t.evidence,
      touchedTargets: v.touchedTargets,
      ...(v.deviation ? { deviation: v.deviation } : {}),
    };
  });
  return { ...artifact, tasks, notes };
}
