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
 * What a "run" is: the PLAN it verifies. The state records the digest of the PLAN.md
 * it was counted against. When the plan's bytes change:
 *  - the new digest is ADMITTED (the review-round ledger holds a `pass` round — or a host
 *    settlement — for exactly that digest): a new run, fresh counter, no verdict carried;
 *  - otherwise (a phase tick, an amend, a raw edit): the attempts carry forward — an edit
 *    must never buy more councils — but the `last` verdict is DROPPED, because a verdict is
 *    only valid for the digest it judged.
 * The same plan keeps its counter however it was rewritten, and whichever path wrote PLAN.md.
 *
 * Host settlement (`settlePlanReview`) does not record the digest it admits; it marks the
 * newest round `settled`. That round's own digest is what the ledger can vouch for, so a
 * settled round counts as admission only for the digest it reviewed.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { planningArtifact } from "./paths.js";
import { currentPlanDigest, readReviewRounds } from "./plan-review-convergence.js";
import type { VerifyVerdict } from "./verify-council.js";

const FILE = "VERIFY-COUNCIL-STATE.json";

export interface VerifyCouncilState {
  /**
   * Digest of the PLAN.md this counter belongs to. `null` is the explicit "no plan" bucket:
   * it counts attempts, but a verdict recorded under it is never carried as a pass.
   */
  planDigest: string | null;
  /** Verify councils started for this plan (an attempt counts when it is bought). */
  runs: number;
  /** The newest bought council's verdict and open concerns (carried as open items at the cap). */
  last?: { verdict: VerifyVerdict; concerns: string[] };
}

const fresh = (planDigest: string | null): VerifyCouncilState => ({ planDigest, runs: 0 });

/** The review-round ledger admitted exactly this plan content (council pass, or host settlement of it). */
function planDigestAdmitted(cwd: string, digest: string | null): boolean {
  if (digest === null) return false;
  return readReviewRounds(cwd).rounds.some((r) => r.planDigest === digest && (r.verdict === "pass" || !!r.settled));
}

export function readVerifyCouncilState(cwd: string): VerifyCouncilState {
  const planDigest = currentPlanDigest(cwd);
  const path = planningArtifact(cwd, FILE);
  if (!existsSync(path)) return fresh(planDigest);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VerifyCouncilState>;
    const runs = Number.isSafeInteger(parsed.runs) && (parsed.runs as number) >= 0 ? (parsed.runs as number) : 0;
    // The plan's bytes changed (or this is an older, digest-less state).
    if (!("planDigest" in parsed) || (parsed.planDigest ?? null) !== planDigest) {
      if (planDigestAdmitted(cwd, planDigest)) return fresh(planDigest);
      return { planDigest, runs };
    }
    const last =
      parsed.last && typeof parsed.last.verdict === "string" && Array.isArray(parsed.last.concerns)
        ? { verdict: parsed.last.verdict, concerns: parsed.last.concerns.map(String) }
        : undefined;
    return { planDigest, runs, ...(last ? { last } : {}) };
  } catch (err) {
    // An unreadable counter must not buy unbounded councils: say so and count one attempt.
    console.error(
      `[flow] verify-council state unreadable (${path}), treating it as 1 attempt: ${(err as Error).message}`,
    );
    return { planDigest, runs: 1 };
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
