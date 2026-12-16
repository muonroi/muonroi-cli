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
 * it was counted against; a different digest (a new run, or a revised plan, which must
 * pass plan review again under its own budget) reads as a fresh state — no attempts, and
 * no `last` verdict carried across. The same plan keeps its counter however many times
 * `flow_plan` rewrites it byte-identically, and whichever path wrote PLAN.md.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { planningArtifact } from "./paths.js";
import { currentPlanDigest } from "./plan-review-convergence.js";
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

export function readVerifyCouncilState(cwd: string): VerifyCouncilState {
  const planDigest = currentPlanDigest(cwd);
  const path = planningArtifact(cwd, FILE);
  if (!existsSync(path)) return fresh(planDigest);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VerifyCouncilState>;
    // Another plan's (or an older, digest-less) state is not this run's: start clean.
    if ((parsed.planDigest ?? null) !== planDigest || !("planDigest" in parsed)) return fresh(planDigest);
    const runs = Number.isSafeInteger(parsed.runs) && (parsed.runs as number) >= 0 ? (parsed.runs as number) : 0;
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
export function writeVerifyCouncilState(cwd: string, state: Omit<VerifyCouncilState, "planDigest">): boolean {
  const path = planningArtifact(cwd, FILE);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ ...state, planDigest: currentPlanDigest(cwd) }, null, 2)}\n`, "utf8");
    return true;
  } catch (err) {
    console.error(`[flow] verify-council state not persisted (${path}): ${(err as Error).message}`);
    return false;
  }
}
