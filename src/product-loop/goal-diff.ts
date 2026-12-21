/** Read committed, working-tree and untracked evidence for the goal check. */
import { statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { createGitSpawnBudget, runGitSpawn } from "../utils/git-spawn.js";
import { logger } from "../utils/logger.js";

/** Per-command wall clock for the git reads. */
const GIT_TIMEOUT_MS = 20_000;

const GIT_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * D10 — git's own message for "this commit has no parent" (a repo's first
 * commit; there is no `HEAD~1`). The ONLY failure text on the `HEAD~N..HEAD`
 * fallback that still means "no-diff" rather than "diff-unreadable" — see
 * `readCommittedDiff`.
 *
 * MEASURED against a real 2-commit repository: `git diff HEAD~5 HEAD` exits 128
 * with `fatal: ambiguous argument 'HEAD~5': unknown revision or path not in the
 * working tree.` — the same text, so the clamp below and this regex agree.
 */
const MISSING_HEAD_TILDE_1_RE = /unknown revision or path not in the working tree/i;

/**
 * How far back the committed half reaches when no sprint base was recorded.
 *
 * A NAMED limit, which is the whole point: the previous behaviour was an
 * unstated `HEAD~1`, and a one-commit window is exactly how the measured defect
 * missed three of a sprint's four commits. Derived from that same measurement —
 * run `muc2joffe506` landed 11 commits between its recorded base and HEAD across
 * two sprints, so 20 covers the measured run with ~2x headroom.
 *
 * Reaching too far is bounded on both ends and cannot run away: the range is
 * clamped to the commits that actually exist (`rev-list --count`, so `HEAD~N` is
 * never asked for on a shallower history), and the PROMPT is bounded by
 * {@link GOAL_GATE_DIFF_BUDGET} + `budgetDiffByFile` regardless of how many
 * commits the range spans. The cost of a deeper range is one `git diff`, and the
 * risk is judging work from before this sprint — over-inclusion, which costs at
 * worst one iteration, against the under-inclusion that produced a rubber stamp.
 */
export const GOAL_GATE_FALLBACK_COMMIT_DEPTH = 20;

/**
 * How many untracked files are rendered before the read stops.
 *
 * Two independent ceilings meet here. `budgetDiffByFile` floors every file at
 * {@link MIN_FILE_SHARE} characters, so at 200 files the diff already claims
 * 80,000 characters — 3.3x {@link GOAL_GATE_DIFF_BUDGET} — and a 201st file
 * cannot show the judge anything it would not already have. And rendering costs
 * one process per file: MEASURED at 2,614 ms for 100 files on the machine this
 * was developed on, so 200 is ~5 s of a sprint that runs for minutes.
 */
export const GOAL_GATE_MAX_UNTRACKED_FILES = 200;

/**
 * Above this size an untracked file is named but not read.
 *
 * Derived, not guessed: a single file's share of the prompt can never exceed
 * {@link GOAL_GATE_DIFF_BUDGET} (24,000 characters), so 2 MiB is already ~87x
 * the most any one file could ever be shown. Reading further only buys memory
 * pressure on a file the budget will truncate anyway.
 */
export const GOAL_GATE_UNTRACKED_FILE_MAX_BYTES = 2 * 1024 * 1024;

// ─── the change ──────────────────────────────────────────────────────────────

/**
 * Which sources the judged diff was actually read from.
 *
 * Reported to the user (`sprint-runner.ts`: "judged on the ${diffOrigin} diff")
 * and persisted in the sprint's gate record, so every member names a real read
 * and nothing more. `"last-commit"` was retired with the one-commit window it
 * described: there is no longer any path that reads exactly the last commit.
 */
export type DiffOrigin =
  /** Uncommitted change only — tracked edits plus untracked additions. */
  | "working-tree"
  /** Commits since the base the run recorded, only. */
  | "sprint-commits"
  /** Both: commits since the recorded base, plus the uncommitted change. */
  | "sprint-commits+working-tree"
  /**
   * Commits only, over the BOUNDED fallback range — no base was recorded, or the
   * recorded one was unusable. May reach back past this sprint; says so by name.
   */
  | "recent-commits"
  /** Both, with the bounded fallback range standing in for a recorded base. */
  | "recent-commits+working-tree";

/** Which committed range a read used. Half of a {@link DiffOrigin}. */
type CommittedKind = "sprint-commits" | "recent-commits";

export type DiffRead =
  | { ok: true; diff: string; origin: DiffOrigin }
  | { ok: false; reason: "no-diff" | "diff-unreadable"; detail: string };

function git(
  cwd: string,
  args: string[],
  /**
   * Exit codes that are an ANSWER rather than a failure. `diff --no-index`
   * exits 1 to mean "these differ", which for a file being compared against
   * nothing is the only outcome that ever happens.
   */
  okStatuses: readonly number[] = [0],
): { ok: boolean; stdout: string; detail: string } {
  // D10 — moved onto the shared, resilient spawn helper (retry on a spawn-level
  // failure such as `ETIMEDOUT` on a loaded machine) instead of a bare
  // `spawnSync` with no retry. A fresh per-call budget of `GIT_TIMEOUT_MS`
  // keeps this "per-command wall clock" (the doc comment above it), not a
  // budget shared across the several `git()` calls one `readChangeDiff` makes.
  const res = runGitSpawn(
    args,
    cwd,
    args[0] ?? "git",
    "goal-contradiction-gate",
    createGitSpawnBudget(GIT_TIMEOUT_MS),
    { okStatuses, maxBuffer: GIT_MAX_BUFFER },
  );
  return { ok: res.ok, stdout: res.stdout, detail: res.error ?? "" };
}

/** Options for {@link readChangeDiff}. */
export interface ChangeDiffOptions {
  /**
   * A directory whose contents are the RUN's output rather than the CHANGE's —
   * excluded from BOTH halves of the read: the untracked scan, and the tracked
   * diffs (working tree and committed range). Absolute, or relative to `cwd`.
   * See the module header for the 49-of-57 measurement that makes this
   * load-bearing, and for why it has to cover committed paths too.
   */
  excludeDir?: string;
  /**
   * The commit this unit of work started from, when the caller knows it. The
   * committed half is then `<sinceCommit>..HEAD`.
   *
   * Validated before use (`merge-base --is-ancestor`): a SHA this repository
   * cannot resolve, or one that is not an ancestor of HEAD — a baseline written
   * on another branch or before a history rewrite — is stale garbage rather than
   * knowledge, and degrades to the bounded fallback range with the origin saying
   * so. See the module header for where a base is and is not recorded.
   */
  sinceCommit?: string;
  /** Injectable only so the cap can be proven to engage without 200 real files. */
  maxUntrackedFiles?: number;
}

/**
 * The untracked-but-not-ignored half of the change, rendered as a unified diff.
 *
 * Nothing here writes: `ls-files --others` reads the ignore rules, and
 * `diff --no-index` compares two paths on disk without consulting the index at
 * all. A `git add -N` would produce a shorter implementation and would silently
 * restage a customer's repository mid-run.
 */
function readUntrackedDiff(
  cwd: string,
  opts: ChangeDiffOptions,
): { ok: true; diff: string } | { ok: false; detail: string } {
  const listed = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!listed.ok) return { ok: false, detail: listed.detail };

  const excludePrefix = normalizeExcludePrefix(cwd, opts.excludeDir);
  const all = listed.stdout
    .split("\0")
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .filter((p) => !excludePrefix || !p.startsWith(excludePrefix));

  const cap = opts.maxUntrackedFiles ?? GOAL_GATE_MAX_UNTRACKED_FILES;
  const paths = all.slice(0, cap);
  if (all.length > paths.length) {
    logger.warn(
      "orchestrator",
      "[goal-gate] more untracked files than the judge's budget can show — the rest are not read",
      {
        cwd,
        untrackedFiles: all.length,
        shown: paths.length,
      },
    );
  }

  const sections: string[] = [];
  for (const p of paths) {
    const oversized = untrackedFileSize(cwd, p);
    if (oversized !== null && oversized > GOAL_GATE_UNTRACKED_FILE_MAX_BYTES) {
      sections.push(
        `diff --git a/${p} b/${p}\nnew file mode 100644\n… [new file, ${oversized} bytes — larger than any share of the judge's budget, content not read]`,
      );
      continue;
    }
    // Exit 1 is the normal answer here: a file compared against nothing differs.
    const rendered = git(cwd, ["diff", "--no-index", "--", "/dev/null", p], [0, 1]);
    if (!rendered.ok) {
      // One unreadable path is not a reason to lose the other 56. It is still
      // named, so a reader can see the judge was not shown it.
      logger.warn("orchestrator", "[goal-gate] could not render an untracked file into the diff", {
        cwd,
        path: p,
        detail: rendered.detail,
      });
      sections.push(
        `diff --git a/${p} b/${p}\nnew file mode 100644\n… [new file, could not be read: ${rendered.detail}]`,
      );
      continue;
    }
    if (rendered.stdout.trim()) sections.push(rendered.stdout.replace(/\n+$/, ""));
  }
  return { ok: true, diff: sections.join("\n") };
}

/**
 * `excludeDir` as trailing pathspec args for a tracked `git diff`, or `[]`.
 *
 * Deliberately exclude-ONLY, with no `.` alongside it. MEASURED on a real
 * repository from a SUBDIRECTORY of it, `git diff HEAD~1 HEAD --name-only`:
 *
 *   no pathspec            → sub/.muonroi-flow/book.md, sub/inner.txt, top.txt
 *   `-- . :(exclude)…`     → sub/inner.txt                 ← `top.txt` LOST
 *   `-- :(exclude)…`       → sub/inner.txt, top.txt        ← the exclusion only
 *
 * A `.` limits the diff to the cwd subtree, and `cwd` here is the project
 * directory, which is not guaranteed to be the git root. Silently shrinking the
 * change is the defect this module exists to close, so the inclusive pathspec is
 * left off: git applies an exclude-only pathspec to the result set it would have
 * produced with no pathspec at all.
 */
function excludePathspecArgs(cwd: string, excludeDir: string | undefined): string[] {
  const prefix = normalizeExcludePrefix(cwd, excludeDir);
  return prefix ? ["--", `:(exclude)${prefix}`] : [];
}

/** `excludeDir` as a `cwd`-relative, slash-separated prefix, or "" when it is outside `cwd`. */
function normalizeExcludePrefix(cwd: string, excludeDir: string | undefined): string {
  if (!excludeDir) return "";
  const rel = isAbsolute(excludeDir) ? relative(cwd, excludeDir) : excludeDir;
  const posix = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!posix || posix.startsWith("..")) return "";
  return `${posix}/`;
}

function untrackedFileSize(cwd: string, relPath: string): number | null {
  try {
    return statSync(join(cwd, relPath)).size;
  } catch (err) {
    // A path git listed a moment ago and fs cannot stat now (a race with the
    // sprint's own writes, a symlink to nowhere). Fall through to the render,
    // which will report its own failure rather than this one.
    logger.warn("orchestrator", "[goal-gate] could not size an untracked file before reading it", {
      cwd,
      path: relPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * The COMMITTED half of the change: what this unit of work has already landed.
 *
 * `empty: true` is a DETERMINATION that nothing was committed, not a failure to
 * look — the two must not be collapsed, which is the same D10 rule the
 * `HEAD~N` branch below preserves. A failure is `{ ok: false }` and reaches the
 * caller as `diff-unreadable`.
 */
function readCommittedDiff(
  cwd: string,
  opts: ChangeDiffOptions,
): { ok: true; diff: string; kind: CommittedKind } | { ok: false; detail: string } {
  const pathspec = excludePathspecArgs(cwd, opts.excludeDir);

  // 1 — a recorded base, if it survives validation.
  const base = opts.sinceCommit?.trim();
  if (base) {
    // Exit 0 = ancestor; MEASURED exit 1 = not an ancestor and exit 128 =
    // `fatal: Not a valid commit name`. Both land here as `!ok`, and both mean
    // the same thing for us: this SHA cannot describe where the work started, so
    // it is not used. `runGitSpawn` never retries a real git verdict, so the
    // rejected case costs one process.
    const ancestry = git(cwd, ["merge-base", "--is-ancestor", base, "HEAD"]);
    if (ancestry.ok) {
      const ranged = git(cwd, ["diff", base, "HEAD", ...pathspec]);
      if (ranged.ok) return { ok: true, diff: ranged.stdout.trim(), kind: "sprint-commits" };
      return { ok: false, detail: `could not diff ${base}..HEAD: ${ranged.detail}` };
    }
    logger.warn(
      "orchestrator",
      "[goal-gate] the recorded base commit is not usable in this repository — falling back to the bounded commit range",
      { cwd, base, detail: ancestry.detail },
    );
  }

  // 2 — the bounded fallback. The depth is CLAMPED to the commits that exist, so
  // `HEAD~N` is never asked for on a shallower history (MEASURED: `git diff
  // HEAD~5 HEAD` on a 2-commit repo exits 128). `--max-count` keeps the count
  // itself bounded — it never walks a long history to answer "at least N?".
  const counted = git(cwd, ["rev-list", "--count", `--max-count=${GOAL_GATE_FALLBACK_COMMIT_DEPTH + 1}`, "HEAD"]);
  if (!counted.ok) return { ok: false, detail: `could not count commits: ${counted.detail}` };
  const available = Number.parseInt(counted.stdout.trim(), 10);
  if (!Number.isFinite(available)) {
    return { ok: false, detail: `could not parse the commit count: ${JSON.stringify(counted.stdout.slice(0, 200))}` };
  }
  // One commit means there is no prior commit to compare against, which — unlike
  // a failed read — really is "nothing was committed".
  const depth = Math.min(GOAL_GATE_FALLBACK_COMMIT_DEPTH, available - 1);
  if (depth < 1) return { ok: true, diff: "", kind: "recent-commits" };

  const ranged = git(cwd, ["diff", `HEAD~${depth}`, "HEAD", ...pathspec]);
  if (ranged.ok) return { ok: true, diff: ranged.stdout.trim(), kind: "recent-commits" };
  // D10 — a FAILED range diff is not automatically proof nothing changed. It
  // genuinely is in the one case git reports deterministically: the revision does
  // not exist, so there is no prior commit to compare against. The clamp above
  // should already have prevented that, but grafts and replace refs can still
  // produce it, and keeping the branch costs nothing. Any OTHER failure (a
  // spawn-level `ETIMEDOUT`, a repo that stopped being readable mid-run, …) is
  // NOT that — it is "we cannot tell", and was once collapsed into the same
  // "no-diff" by a bare ternary.
  if (MISSING_HEAD_TILDE_1_RE.test(ranged.detail)) return { ok: true, diff: "", kind: "recent-commits" };
  return { ok: false, detail: ranged.detail };
}

/**
 * Read what this unit of work changed: the UNION of what it committed and what
 * it left uncommitted.
 *
 * Both halves are always read, and neither can suppress the other — see the
 * module header for the measured run where four stray `.db` files in the working
 * tree hid four commits of real work behind an `aligned` verdict, and for the
 * `recipe-merge.ts:69` union argument this follows.
 *
 * The uncommitted half means BOTH of its own halves: tracked edits from
 * `diff HEAD`, and untracked-not-ignored additions, which that command does not
 * show at all.
 *
 * Failure directions, deliberately distinct: both halves empty is `no-diff`
 * ("nothing was changed"); any half that could not be READ is `diff-unreadable`
 * ("we cannot tell") and never a partial pass. A gate that cannot determine what
 * changed must not get as far as a verdict — the whole defect class here is a
 * verdict rendered about something other than the change.
 */
export function readChangeDiff(cwd: string, opts: ChangeDiffOptions = {}): DiffRead {
  const worktree = git(cwd, ["diff", "HEAD", ...excludePathspecArgs(cwd, opts.excludeDir)]);
  if (!worktree.ok) {
    logger.error("orchestrator", "[goal-gate] could not read the working-tree diff — gate skipped for this change", {
      cwd,
      detail: worktree.detail,
    });
    return { ok: false, reason: "diff-unreadable", detail: worktree.detail };
  }

  const untracked = readUntrackedDiff(cwd, opts);
  if (!untracked.ok) {
    // The tracked half alone is what the live run was judged on, and it was the
    // wrong answer. Reporting a partial view as the whole change is the failure
    // this section exists to close, so an unreadable enumeration is unreadable.
    logger.error("orchestrator", "[goal-gate] could not enumerate untracked files — gate skipped for this change", {
      cwd,
      detail: untracked.detail,
    });
    return { ok: false, reason: "diff-unreadable", detail: untracked.detail };
  }

  const committed = readCommittedDiff(cwd, opts);
  if (!committed.ok) {
    // Same rule as the untracked enumeration above, for the same reason: the
    // half we CAN see is not the change, and judging it as though it were is
    // exactly the rubber stamp measured in the module header.
    logger.error(
      "orchestrator",
      "[goal-gate] could not read the committed half of the change — gate skipped for this change",
      { cwd, detail: committed.detail },
    );
    return { ok: false, reason: "diff-unreadable", detail: committed.detail };
  }

  const pending = [worktree.stdout.trim(), untracked.diff.trim()].filter((s) => s.length > 0).join("\n");
  // Committed first: base → HEAD → working tree is the order the change happened
  // in. Nothing is deduplicated across the two — a file this sprint both
  // committed and then edited again contributes two sections, because they are
  // different hunks, and merging them would invent a diff nobody produced.
  //
  // No "committed" / "pending" header is inserted between them, deliberately:
  // `splitDiffByFile` keys on `diff --git ` lines and DROPS everything before the
  // first one, so a header would survive a small diff and silently vanish from a
  // budgeted one. The provenance lives in `origin`, which is reported and
  // persisted, rather than in a string that disappears under load.
  const diff = [committed.diff, pending].filter((s) => s.length > 0).join("\n");
  if (diff) {
    // The `+working-tree` spellings are template-literal types over
    // `CommittedKind`, so every DiffOrigin member is reachable here and no cast
    // is needed — add a member to the union and this stops compiling.
    const origin: DiffOrigin = committed.diff
      ? pending
        ? `${committed.kind}+working-tree`
        : committed.kind
      : "working-tree";
    return { ok: true, diff, origin };
  }

  return {
    ok: false,
    reason: "no-diff",
    detail: opts.sinceCommit
      ? `no changes in the working tree and none committed since ${opts.sinceCommit}`
      : "no changes in the working tree and none in the bounded commit range",
  };
}
