/**
 * The catalog of resumable `/ideal` runs in a flow directory: every run with a
 * usable manifest that is neither aborted nor terminal, newest first, and the
 * ready-to-retype `/ideal resume <id>` lines that name them on a failure path.
 *
 * One job: answer "which runs can be resumed?". Read-only.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { readManifest } from "./artifact-io.js";

/**
 * Every resumable run, newest first.
 *
 * "Resumable" = a run with a USABLE manifest (one carrying an `Idea:`; a run
 * that crashed before its idea was written cannot be replayed) AND neither
 * aborted nor terminal (`doneAt` is set on done-gate pass / ship / abort).
 * Sorted by manifest `createdAt` descending, so a bare `/ideal resume` continues
 * the most recent incomplete run without the user having to remember the runId.
 *
 * This returns the whole list rather than just the newest because the failure
 * paths in `runResume` / `runStatus` need to NAME the alternatives, not merely
 * pick one — see `describeResumableAlternatives`.
 */
export async function listIncompleteRuns(flowDir: string): Promise<Array<{ id: string; idea: string }>> {
  const runsRoot = path.join(flowDir, "runs");
  let entries: string[];
  try {
    entries = (await fs.readdir(runsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    // No runs directory yet → nothing to resume. Not an error worth surfacing.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.error(`[product-loop] listIncompleteRuns: readdir failed: ${(err as Error)?.message}`);
    }
    return [];
  }
  const candidates: Array<{ id: string; idea: string; createdAt: number }> = [];
  for (const id of entries) {
    const m = await readManifest(flowDir, id).catch((e) => {
      console.error(`[product-loop] listIncompleteRuns: manifest read failed for ${id}: ${e?.message}`);
      return null;
    });
    if (!m) continue; // no usable manifest → not resumable
    if (m.aborted) continue; // hard-killed
    if (m.doneAt) continue; // terminal (done / shipped)
    const createdAt = m.createdAt instanceof Date && !Number.isNaN(m.createdAt.getTime()) ? m.createdAt.getTime() : 0;
    candidates.push({ id, idea: m.idea, createdAt });
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  return candidates.map(({ id, idea }) => ({ id, idea }));
}

/** The newest resumable run, or null. See `listIncompleteRuns` for the rule. */
export async function findLatestIncompleteRun(flowDir: string): Promise<{ id: string; idea: string } | null> {
  return (await listIncompleteRuns(flowDir))[0] ?? null;
}

/**
 * Name which runs the caller CAN resume, for a failure path that has already
 * enumerated the flow directory and therefore already knows.
 *
 * It never picks a run for the user and never redirects: the ids are printed as
 * ready-to-retype commands. `excludeRunId` drops the run that just failed, so
 * the answer is never "try the thing that did not work".
 */
export async function describeResumableAlternatives(flowDir: string, excludeRunId?: string): Promise<string> {
  const candidates = (await listIncompleteRuns(flowDir)).filter((c) => c.id !== excludeRunId);
  if (candidates.length === 0) return 'No resumable run in this project — start one with /ideal "<idea>".';
  const shown = candidates
    .slice(0, 5)
    .map((c) => `  /ideal resume ${c.id}   ${c.idea.slice(0, 60)}`)
    .join("\n");
  const more = candidates.length > 5 ? `\n  …and ${candidates.length - 5} more (/ideal status)` : "";
  return `Resumable ${candidates.length === 1 ? "run" : `runs (${candidates.length})`}:\n${shown}${more}`;
}
