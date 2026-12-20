/**
 * The read-only `/ideal` subcommands: `status` (every run, or one run's detail:
 * manifest, Resume Digest, sprint outcomes, measured phase spend) and `review`
 * (a run's scored sprint table plus its composed transcript).
 *
 * One job: render what is on disk about runs. Nothing here writes.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parseResumeDigest, readSprintOutcomes } from "../flow/run-artifacts.js";
import { getActiveRunId, loadRun } from "../flow/run-manager.js";
import type { StreamChunk } from "../types/index.js";
import { inspectManifest, readIterations } from "./artifact-io.js";
import { composeRunTranscript } from "./cross-run-memory.js";
import type { ProductLoopOptions, ProductLoopResult } from "./product-loop-options.js";
import { describeResumableAlternatives } from "./run-catalog.js";
import { describeVerdictFailure } from "./run-verdict.js";

export async function* runStatus(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  const runsRoot = path.join(opts.flowDir, "runs");
  let entries: string[] = [];
  try {
    // Directories only. `readdir` also returns stray files (`.DS_Store`,
    // `Thumbs.db`), and each one used to inflate the "Active runs (N)" count
    // with something that can never have a row.
    entries = (await fs.readdir(runsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      console.error(`[product-loop] status: cannot list ${runsRoot}: ${(err as Error)?.message}`);
      yield { type: "content", content: `Cannot read ${runsRoot}: ${(err as Error)?.message}\n` } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "runs_dir_unreadable" };
    }
    yield { type: "content", content: "No runs found.\n" } as StreamChunk;
    return { runId: "", stage: "approved", success: true };
  }

  if (opts.runId) {
    const inspection = await inspectManifest(opts.flowDir, opts.runId);
    const m = inspection.manifest;
    if (!m) {
      // "Run not found" was said for a run that plainly exists on disk. Name
      // what was actually wrong, and what can be done instead.
      const exists = entries.includes(opts.runId);
      const head = exists
        ? `Run ${opts.runId} cannot be read: ${inspection.defect?.detail ?? "manifest unusable"}`
        : `Run not found: ${opts.runId}`;
      const lines = [head];
      if (exists && inspection.createdAt) lines.push(`  Created: ${inspection.createdAt.toISOString()}`);
      lines.push(await describeResumableAlternatives(opts.flowDir, opts.runId));
      yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
      return { runId: opts.runId, stage: "error", success: false, reason: exists ? "manifest_missing" : "not_found" };
    }
    const iters = await readIterations(opts.flowDir, opts.runId);
    const digest = await readResumeDigest(opts.flowDir, opts.runId);
    const outcomes = await readSprintOutcomes(opts.flowDir, opts.runId).catch(() => []);
    const lines = [
      `Run ${opts.runId}: ${m.idea}`,
      `MaxSprints: ${m.maxSprints ?? "none"}  DoneThreshold: ${m.doneThreshold}`,
      `Iterations: ${iters.length}  Aborted: ${m.aborted ?? false}  DoneAt: ${m.doneAt?.toISOString() ?? "—"}`,
    ];
    if (digest) {
      lines.push(
        "",
        "Resume Digest:",
        `  Stage: ${digest.stage}` +
          (typeof digest.sprintN === "number" ? `  Sprint: ${digest.sprintN}` : "") +
          (typeof digest.score === "number" ? `  Score: ${digest.score.toFixed(2)}` : "") +
          (digest.verify ? `  Verify: ${digest.verify}` : ""),
        `  Next: ${digest.nextAction || "—"}`,
      );
    }
    if (outcomes.length > 0) {
      lines.push("", "Sprints:");
      for (const o of outcomes) {
        lines.push(
          `  #${o.sprintN}  ${o.pass ? "✓ pass" : "✗ fail"}  score=${o.score.toFixed(2)}  verify=${o.verify}` +
            // F9 - name the cause, not just the condition. `engineering_floor`
            // alone leaves four possible causes and identifies none of them.
            (describeVerdictFailure(o) ? `  (${describeVerdictFailure(o)})` : ""),
        );
      }
    }
    // Measured spend per phase (no cap to show it against — `/ideal` has none).
    // This replaces the old "Cap: $N" line; the measurement is what stays.
    const { renderPhaseSpendSummary } = await import("./phase-budget.js");
    lines.push("", "Phase spend:", await renderPhaseSpendSummary(opts.flowDir, opts.runId));
    yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
    return { runId: opts.runId, stage: "approved", success: true };
  }

  // The header used to count `entries` while the loop `continue`d past any run
  // whose manifest would not parse — so the number promised rows that never
  // appeared, and the run it dropped was BY DEFINITION the one with a problem
  // (observed: "Active runs (2):" above a single row, the missing one being the
  // run the user had just asked about). The count is now DERIVED from the rows,
  // so the two cannot disagree again, and an unreadable run gets a row that says
  // what is known about it and why the rest is not.
  const rows: string[] = [];
  for (const id of entries) {
    const inspection = await inspectManifest(opts.flowDir, id);
    const iters = await readIterations(opts.flowDir, id).catch((err) => {
      console.error(`[product-loop] status: iterations.md unreadable for run ${id}: ${(err as Error)?.message}`);
      return [];
    });
    const digest = await readResumeDigest(opts.flowDir, id).catch((err) => {
      console.error(`[product-loop] status: resume digest unreadable for run ${id}: ${(err as Error)?.message}`);
      return null;
    });
    const stagePart = digest ? `  stage=${digest.stage}` : "";

    if (!inspection.manifest) {
      const created = inspection.createdAt ? `  created=${inspection.createdAt.toISOString()}` : "";
      rows.push(
        `  ${id}  <unreadable: ${inspection.defect?.detail ?? "manifest unusable"}>` +
          `  sprints=${iters.length}${stagePart}${created}`,
      );
      continue;
    }
    const m = inspection.manifest;
    rows.push(`  ${id}  ${m.idea.slice(0, 60)}  sprints=${iters.length}${stagePart}  aborted=${m.aborted ?? false}`);
  }

  const lines: string[] = [`Active runs (${rows.length}):`, ...rows];

  // The project's `## Active Run` can name a run none of the rows above can be
  // used for (see `claimActiveRunSlot`). Saying so here is the difference
  // between a visible zombie and an invisible one.
  const activeHolder = await getActiveRunId(opts.flowDir).catch((err) => {
    console.error(`[product-loop] status: cannot read Active Run pointer: ${(err as Error)?.message}`);
    return null;
  });
  if (activeHolder) {
    const held = await inspectManifest(opts.flowDir, activeHolder);
    if (!held.manifest) {
      lines.push(
        "",
        `Note: this project's Active Run is ${activeHolder}, which cannot be used ` +
          `(${held.defect?.detail ?? "manifest unusable"}).`,
        `  The next /ideal run takes the pointer over; ${activeHolder} is left on disk untouched.`,
      );
    }
  }

  yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
  return { runId: "", stage: "approved", success: true };
}

/** Does `runs/<runId>/` exist? Distinguishes "wrong id" from "broken run". */
async function runDirExists(flowDir: string, runId: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(flowDir, "runs", runId))).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.error(`[product-loop] runDirExists(${runId}) failed: ${(err as Error)?.message}`);
    }
    return false;
  }
}

/**
 * Read + parse the structured Resume Digest from a run's top-level state.md.
 * Returns null when the run has no digest yet (or only a legacy one-liner).
 */
async function readResumeDigest(flowDir: string, runId: string) {
  const run = await loadRun(flowDir, runId).catch(() => null);
  if (!run) return null;
  return parseResumeDigest(run.state.sections.get("Resume Digest"));
}

/**
 * `/ideal review [runId]` — render a run's composed transcript plus a scored
 * sprint table. Read-only. With no runId, reviews the most recent run (any
 * status — review is a post-hoc lens, not restricted to incomplete runs).
 */
export async function* runReview(opts: ProductLoopOptions): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  let resolvedRunId = opts.runId;
  if (!resolvedRunId) {
    const runsRoot = path.join(opts.flowDir, "runs");
    let entries: string[] = [];
    try {
      entries = (await fs.readdir(runsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error(`[product-loop] review: cannot list ${runsRoot}: ${(err as Error)?.message}`);
      }
      yield { type: "content", content: "No runs to review.\n" } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "no_runs" };
    }
    const dated: Array<{ id: string; createdAt: number }> = [];
    const skipped: string[] = [];
    for (const id of entries) {
      const inspection = await inspectManifest(opts.flowDir, id);
      if (!inspection.manifest) {
        skipped.push(`  ${id} — ${inspection.defect?.detail ?? "manifest unusable"}`);
        continue;
      }
      const m = inspection.manifest;
      const createdAt = m.createdAt instanceof Date && !Number.isNaN(m.createdAt.getTime()) ? m.createdAt.getTime() : 0;
      dated.push({ id, createdAt });
    }
    if (dated.length === 0) {
      // "No runs to review" said over N run directories is the same lie
      // `/ideal status` was telling: it hid exactly the runs with a problem.
      const lines =
        skipped.length === 0
          ? ["No runs to review."]
          : [
              `No reviewable run — ${skipped.length} run director${skipped.length === 1 ? "y" : "ies"} exist but cannot be read:`,
              ...skipped,
            ];
      yield { type: "content", content: `${lines.join("\n")}\n` } as StreamChunk;
      return { runId: "", stage: "error", success: false, reason: "no_runs" };
    }
    dated.sort((a, b) => b.createdAt - a.createdAt);
    resolvedRunId = dated[0]!.id;
  }

  const reviewInspection = await inspectManifest(opts.flowDir, resolvedRunId);
  const manifest = reviewInspection.manifest;
  if (!manifest) {
    const detail = reviewInspection.defect;
    const head =
      detail?.code === "missing_file" && !(await runDirExists(opts.flowDir, resolvedRunId))
        ? `Run not found: ${resolvedRunId}`
        : `Run ${resolvedRunId} cannot be reviewed: ${detail?.detail ?? "manifest unusable"}`;
    yield { type: "content", content: `${head}\n` } as StreamChunk;
    return { runId: resolvedRunId, stage: "error", success: false, reason: "not_found" };
  }

  const header = [
    `# Review — run ${resolvedRunId}`,
    "",
    `Idea: ${manifest.idea}`,
    `Aborted: ${manifest.aborted ?? false}  DoneAt: ${manifest.doneAt?.toISOString() ?? "—"}`,
  ];
  const digest = await readResumeDigest(opts.flowDir, resolvedRunId);
  if (digest) {
    header.push(`Last stage: ${digest.stage} — ${digest.nextAction || "—"}`);
  }

  const outcomes = await readSprintOutcomes(opts.flowDir, resolvedRunId).catch(() => []);
  if (outcomes.length > 0) {
    header.push(
      "",
      "## Sprint scores",
      "",
      "| Sprint | Result | Score | Verify | Failed condition | Reason |",
      "|---|---|---|---|---|---|",
    );
    for (const o of outcomes) {
      header.push(
        `| ${o.sprintN} | ${o.pass ? "pass" : "fail"} | ${o.score.toFixed(2)} | ${o.verify} | ${o.failedCondition ?? "—"} | ${o.reason ?? "—"} |`,
      );
    }
  }

  yield { type: "content", content: `${header.join("\n")}\n` } as StreamChunk;

  // The composed transcript (manifest/roadmap/delegations/gray-areas) rounds out
  // the review with the actual debate + spec text. Bounded to 32KB by the composer.
  const transcript = await composeRunTranscript(opts.flowDir, resolvedRunId).catch(() => "");
  if (transcript.trim()) {
    yield { type: "content", content: `\n## Transcript\n${transcript}\n` } as StreamChunk;
  }

  return { runId: resolvedRunId, stage: "approved", success: true };
}
