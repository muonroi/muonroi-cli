/**
 * src/product-loop/verify-floor-git.ts
 *
 * Read the git identity of the tree under test (commit, branch, dirty paths, diff
 * hash) for stamping and checking a floor baseline, and the files this run changed
 * since the baseline's commit. Best-effort: a non-git tree yields nulls, never a
 * throw, and every git failure is logged by the shared `runGitSpawn`. Split out of
 * `verify-floor.ts` (plan: docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

import { createGitSpawnBudget, type GitSpawnBudget, runGitSpawn } from "../utils/git-spawn.js";
import { boundDirtyFiles, sha256Hex, type VerifyBaseline } from "./verify-baseline.js";

/**
 * Run one git command, best-effort: a non-git directory is a legitimate working
 * tree, so any failure yields null rather than throwing.
 *
 * ## The bug this closes
 *
 * The previous version of this helper caught only a SYNCHRONOUS throw from
 * `spawnSync` itself — vanishingly rare (`spawnSync` reports failure via
 * `res.error`/`res.status`, not by throwing). The actual failure path —
 * `res.error` set, or a non-zero exit — returned `null` with NO log line at
 * all, silently. That is how run `mu54vrme4c87`'s baseline recorded
 * `gitCommit: null` while `gitBranch: "master"` resolved fine one call later:
 * `git rev-parse HEAD` failed in that cwd for a reason nothing ever recorded,
 * and the caller (and every reader of the baseline afterward) had no way to
 * tell "git isn't there" from "git failed" from "this really has no commits".
 * Every failure branch below now logs the exit code / spawn error / stderr
 * tail, per the repo's No Silent Catch rule.
 *
 * D7: the actual spawn + retry + logging now lives in the shared
 * `utils/git-spawn.ts` (`runGitSpawn`) — this wrapper only maps that result
 * back to this module's `string | null` contract so every existing caller in
 * this file is unaffected. `budget` is optional and forwarded as-is: a caller
 * making SEVERAL sequential calls (`readGitIdentity`) passes one shared
 * `GitSpawnBudget` so the whole sequence is capped at one total elapsed
 * budget instead of each call getting its own fresh one.
 */
function runGit(args: string[], cwd: string, op: string, budget?: GitSpawnBudget): string | null {
  const result = runGitSpawn(args, cwd, op, "verify-floor", budget);
  return result.ok ? result.stdout.trim() : null;
}

/** Parse `git status --porcelain` lines into plain paths, newest-safe for renames (`old -> new` keeps `new`). */
function parseDirtyPaths(statusOutput: string): string[] {
  const paths = statusOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const rest = line.slice(2).trim();
      const arrow = rest.indexOf(" -> ");
      const p = arrow >= 0 ? rest.slice(arrow + 4) : rest;
      return p.replace(/^"(.*)"$/, "$1");
    })
    .filter(Boolean);
  return boundDirtyFiles(paths);
}

/**
 * Git identity of the tree under test. Used to stamp a baseline and to reject
 * one captured on a different branch. Best-effort: a non-git directory is a
 * legitimate working tree, so failure yields nulls rather than throwing (but,
 * per `runGit`, never silently — see the doc comment there).
 *
 * D7 (acceptance-review fix): this makes up to 4 sequential git calls. They
 * now share ONE `GitSpawnBudget` (`createGitSpawnBudget()`, default 60s
 * total) so the WHOLE identity read is capped at one total elapsed budget —
 * without this, 4 calls each retrying up to 3 attempts at a per-attempt
 * timeout could have blocked this (single, TUI-driving) thread for minutes.
 */
export function readGitIdentity(cwd: string): {
  commit: string | null;
  branch: string | null;
  dirty: boolean | null;
  /** Bounded list of paths from `git status --porcelain`. Null when status could not be read. */
  dirtyFiles: string[] | null;
  /** sha256 of `git diff HEAD`. Null on a clean tree or when the diff could not be read. */
  dirtyDiffHash: string | null;
} {
  const budget = createGitSpawnBudget();
  const commit = runGit(["rev-parse", "HEAD"], cwd, "readGitIdentity", budget);
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd, "readGitIdentity", budget);
  const status = runGit(["status", "--porcelain"], cwd, "readGitIdentity", budget);
  if (status === null) {
    return { commit, branch, dirty: null, dirtyFiles: null, dirtyDiffHash: null };
  }
  const dirty = status.length > 0;
  const dirtyFiles = parseDirtyPaths(status);
  // Only pay for the (potentially large) diff when there is one to hash.
  const diffText = dirty ? runGit(["diff", "HEAD"], cwd, "readGitIdentity", budget) : null;
  const dirtyDiffHash = diffText && diffText.length > 0 ? sha256Hex(diffText) : null;
  return { commit, branch, dirty, dirtyFiles, dirtyDiffHash };
}

/**
 * Files that differ between the baseline's commit and the CURRENT working tree,
 * minus the files the baseline itself already recorded as dirty — i.e. files
 * THIS run touched since the baseline was captured, not ones that were already
 * different before it started. Returns null when there is no commit to diff
 * against (an old-format baseline, or one whose `gitCommit` capture failed) —
 * `attributeBuildFailure` then falls back to the error-set rule alone.
 */
export function computeChangedFilesSinceBaseline(cwd: string, baseline: VerifyBaseline): string[] | null {
  if (!baseline.gitCommit) return null;
  const diffOut = runGit(["diff", "--name-only", baseline.gitCommit], cwd, "computeChangedFilesSinceBaseline");
  if (diffOut === null) return null;
  const changed = diffOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const alreadyDirtyAtBaseline = new Set(baseline.dirtyFiles ?? []);
  return changed.filter((f) => !alreadyDirtyAtBaseline.has(f));
}
