/**
 * FC4 — the verify-council attempt counter, kept in the FLOW run's own state
 * directory next to VERIFY.md / VERIFY-COUNCIL.md (the artifacts flow_verify
 * already writes for this run), not in a per-request object.
 *
 * Why disk: the plan-review budget object is rebuilt for every user-typed message
 * (and per tool-engine invocation for non-orchestrator roles), so a counter held
 * there is a per-request counter. The run's planning directory is the only store
 * that outlives those rebuilds, a process restart and a session resume.
 *
 * What a "run" is: the plan ADMISSION EVENT (R39). PLAN.md mutates during execution
 * (plan-execution ticks phases, amend and write_file/edit_file rewrite it), so its
 * bytes are the wrong key: keyed on the file digest, a phase tick before the first
 * flow_verify of a freshly admitted run inherited the previous run's spent counter,
 * and reverting PLAN.md to any digest the ledger had once admitted zeroed it.
 * The state stores the identity of the newest admitting review round — a council
 * `pass`, or a host settlement — as `{reviewId, at}` (both written by the ledger;
 * `reviewId` is unique per recorded round, `at` is when it admitted). On read:
 *  - the newest admitting round differs from the stored one: a new run, fresh counter;
 *  - it is the same: runs AND the newest verdict carry, whatever happened to PLAN.md
 *    since (ticks, reverts, raw edits do not change admission);
 *  - the ledger holds no admitting round at all (no plan review at this depth): the
 *    counter is bucketed by the current PLAN.md digest — attempts always carry, and
 *    a verdict is dropped when the digest changes (it is never carried across digests).
 * A degraded council's round never admits (it is recorded as non-admission, and it is
 * skipped here even if it carries `pass`).
 * Round 5: a new admitting round that reviewed exactly the plan bytes the stored admission
 * reviewed is the same run (re-reviewing an unchanged plan buys no new councils); and when
 * the ledger reads empty (none recorded, or a torn read) the stored admission is kept, so a
 * torn read cannot reset the counter on the next healthy read. Carrying `last` here does NOT
 * mean a pass is re-recorded: flow_verify carries a pass at the cap only while STATE says
 * `Plan Verified: yes` (a new unreviewed PLAN.md sets it to no without changing admission).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { planningArtifact } from "./paths.js";
import { currentPlanDigest, readReviewRounds } from "./plan-review-convergence.js";
import type { VerifyVerdict } from "./verify-council.js";

const FILE = "VERIFY-COUNCIL-STATE.json";

/** Identity of one admission event in the review-round ledger. */
export interface PlanAdmission {
  /** The admitting round's reviewId (unique per recorded round). */
  reviewId: string;
  /** When it admitted: the round's recordedAt for a council pass, its settled.at for a host settlement. */
  at: string;
  /** Digest of the PLAN.md the admitting round reviewed (null when it recorded none). */
  planDigest?: string | null;
}

export interface VerifyCouncilState {
  /**
   * Digest of the PLAN.md this counter was read against. `null` = no PLAN.md: attempts are
   * counted, but a verdict recorded there is never carried as a pass. The bucket key only
   * when the ledger holds no admission.
   */
  planDigest: string | null;
  /** The admission event this counter belongs to; null/absent = no admission (digest bucket). */
  admission?: PlanAdmission | null;
  /** Verify councils started for this run (an attempt counts when it is bought). */
  runs: number;
  /** The newest bought council's verdict and open concerns (carried as open items at the cap). */
  last?: { verdict: VerifyVerdict; concerns: string[] };
}

/** The newest review round that admitted a plan (council pass or host settlement); null when none. */
export function newestPlanAdmission(cwd: string): PlanAdmission | null {
  const rounds = readReviewRounds(cwd).rounds;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const r = rounds[i]!;
    if (r.degraded) continue;
    const planDigest = r.planDigest ?? null;
    if (r.verdict === "pass") return { reviewId: String(r.reviewId), at: String(r.recordedAt), planDigest };
    if (r.settled) return { reviewId: String(r.reviewId), at: String(r.settled.at ?? r.recordedAt), planDigest };
  }
  return null;
}

const asAdmission = (a: unknown): PlanAdmission | null =>
  a &&
  typeof a === "object" &&
  typeof (a as PlanAdmission).reviewId === "string" &&
  typeof (a as PlanAdmission).at === "string"
    ? {
        reviewId: (a as PlanAdmission).reviewId,
        at: (a as PlanAdmission).at,
        planDigest: typeof (a as PlanAdmission).planDigest === "string" ? (a as PlanAdmission).planDigest : null,
      }
    : null;

/**
 * The counter belongs to `current`: the same admission event, or a re-review that admitted
 * exactly the plan bytes the stored admission admitted (re-reviewing an unchanged plan must
 * not buy another set of verify councils).
 */
const sameRun = (stored: PlanAdmission | null, current: PlanAdmission): boolean =>
  !!stored &&
  ((stored.reviewId === current.reviewId && stored.at === current.at) ||
    (!!stored.planDigest && stored.planDigest === current.planDigest));

export function readVerifyCouncilState(cwd: string): VerifyCouncilState {
  const planDigest = currentPlanDigest(cwd);
  const admission = newestPlanAdmission(cwd);
  const fresh: VerifyCouncilState = { planDigest, admission, runs: 0 };
  const path = planningArtifact(cwd, FILE);
  if (!existsSync(path)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VerifyCouncilState>;
    const runs = Number.isSafeInteger(parsed.runs) && (parsed.runs as number) >= 0 ? (parsed.runs as number) : 0;
    const last =
      parsed.last && typeof parsed.last.verdict === "string" && Array.isArray(parsed.last.concerns)
        ? { verdict: parsed.last.verdict, concerns: parsed.last.concerns.map(String) }
        : undefined;
    const stored = asAdmission(parsed.admission);
    if (admission) {
      // A different (or first) admission event is a new run; the same one carries everything.
      if (!sameRun(stored, admission)) return fresh;
      return { planDigest, admission, runs, ...(last ? { last } : {}) };
    }
    // No admission readable in the ledger (none recorded, or a torn PLAN-REVIEW-ROUNDS.json read):
    // bucket by the plan's bytes, and KEEP the stored admission so a torn read cannot erase it
    // (the next healthy read would otherwise see a "new" admission and reset the counter).
    // A changed (or digest-less legacy) plan keeps its attempts but not the verdict.
    if (!("planDigest" in parsed) || (parsed.planDigest ?? null) !== planDigest) {
      return { planDigest, admission: stored, runs };
    }
    return { planDigest, admission: stored, runs, ...(last ? { last } : {}) };
  } catch (err) {
    // An unreadable counter must not buy unbounded councils: say so and count one attempt.
    console.error(
      `[flow] verify-council state unreadable (${path}), treating it as 1 attempt: ${(err as Error).message}`,
    );
    return { planDigest, admission, runs: 1 };
  }
}

/** Returns false (and logs) when the state could not be persisted: callers must then fail closed. */
export function writeVerifyCouncilState(cwd: string, state: VerifyCouncilState): boolean {
  const path = planningArtifact(cwd, FILE);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    return true;
  } catch (err) {
    console.error(`[flow] verify-council state not persisted (${path}): ${(err as Error).message}`);
    return false;
  }
}
