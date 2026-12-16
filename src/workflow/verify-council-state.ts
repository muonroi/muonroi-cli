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
 * A run ends where a new one begins: `flow_plan` (a new PLAN.md) resets it.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { planningArtifact } from "./paths.js";
import type { VerifyVerdict } from "./verify-council.js";

const FILE = "VERIFY-COUNCIL-STATE.json";

export interface VerifyCouncilState {
  /** Verify councils started for this run (an attempt counts when it is bought). */
  runs: number;
  /** The newest bought council's verdict and open concerns (carried as open items at the cap). */
  last?: { verdict: VerifyVerdict; concerns: string[] };
}

export function readVerifyCouncilState(cwd: string): VerifyCouncilState {
  const path = planningArtifact(cwd, FILE);
  if (!existsSync(path)) return { runs: 0 };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VerifyCouncilState>;
    const runs = Number.isSafeInteger(parsed.runs) && (parsed.runs as number) >= 0 ? (parsed.runs as number) : 0;
    const last =
      parsed.last && typeof parsed.last.verdict === "string" && Array.isArray(parsed.last.concerns)
        ? { verdict: parsed.last.verdict, concerns: parsed.last.concerns.map(String) }
        : undefined;
    return { runs, ...(last ? { last } : {}) };
  } catch (err) {
    // An unreadable counter must not buy unbounded councils: say so and count from the file's existence.
    console.error(
      `[flow] verify-council state unreadable (${path}), treating it as 1 attempt: ${(err as Error).message}`,
    );
    return { runs: 1 };
  }
}

export function writeVerifyCouncilState(cwd: string, state: VerifyCouncilState): void {
  const path = planningArtifact(cwd, FILE);
  try {
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch (err) {
    console.error(`[flow] verify-council state not persisted (${path}): ${(err as Error).message}`);
  }
}

/** A new run (new PLAN.md) starts with no verify-council history. */
export function resetVerifyCouncilState(cwd: string): void {
  if (existsSync(planningArtifact(cwd, FILE))) writeVerifyCouncilState(cwd, { runs: 0 });
}
