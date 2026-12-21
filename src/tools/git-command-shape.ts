/** Identify staging, commit, push and hook bypass syntax without executing a command. */

/**
 * Blank out single/double-quoted substrings so a commit MESSAGE that merely
 * mentions "git push" or "-a" never trips the classifiers. Cheap and good
 * enough — we only need to avoid matching inside obvious quoted args.
 */
export function stripQuoted(command: string): string {
  return command.replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''");
}

// Each classifier scopes to ONE shell clause: `[^|&;\n]*` stops at pipes,
// `&`/`;`, AND newlines (all bash clause separators), so a separate command on
// another line (`git status\necho push`) cannot bleed into a false match. The
// `[ \t]` before the subcommand (not `\s`) keeps the match on one line and
// avoids `--grep=push` / `=push`. Quote-stripping upstream avoids commit-message
// hits. Allowing `[^|&;\n]*` between `git` and the subcommand covers global
// options like `git -c key=val push`.
const PUSH_RE = /\bgit\b[^|&;\n]*[ \t]push\b/;
const BROAD_ADD_RE = /\bgit\b[^|&;\n]*[ \t]add[ \t]+(?:-A\b|--all\b|-u\b|--update\b|\.(?=[ \t]|$))/;
const ADD_ALL_RE = /\bgit\b[^|&;\n]*[ \t]add[ \t]+(?:-A\b|--all\b)/;
const ADD_UPDATE_RE = /\bgit\b[^|&;\n]*[ \t]add[ \t]+(?:-u\b|--update\b)/;
// `-a` / `-am` / `-ma` etc. — a short-flag cluster CONTAINING `a`, terminated by
// whitespace or end (so `-a--otherflag` and `--amend` do NOT match).
const COMMIT_ALL_RE = /\bgit\b[^|&;\n]*[ \t]commit\b[^|&;\n]*[ \t]-[a-z]*a[a-z]*(?=[ \t]|$)/;
// Any `git commit` (with or without `-a`). `commit` must end at whitespace or
// the clause boundary so plumbing like `commit-tree` / `commit-graph` and
// option values like `--grep=commit` do NOT match. Drives the bash-tool LSP
// commit gate so a raw `git commit` cannot bypass the `git_commit` tool's gate.
const COMMIT_RE = /\bgit\b[^|&;\n]*[ \t]commit(?=[ \t]|$)/;

export interface GitCommandShape {
  isPush: boolean;
  /** `git add -A` / `git add .` / `git add --all` / `git commit -a[m]`. */
  isBroadStage: boolean;
  /** Any `git commit` (with or without `-a`). Gated by the LSP commit gate. */
  isCommit: boolean;
  /** `git add -A` / `git add .` / `git add --all` (stages the whole working tree). */
  isBroadAdd: boolean;
  /** `git commit -a[m]` (auto-stages tracked modifications at commit time). */
  isCommitAll: boolean;
  /**
   * What a broad stage would sweep: `all` (tracked + untracked, repo-wide),
   * `cwd` (`git add .` — tracked + untracked under the cwd), `tracked`
   * (`add -u` / `commit -a` — tracked modifications only), or null.
   */
  broadStageScope: "all" | "cwd" | "tracked" | null;
  /** Description of a hook-bypass construct on a commit/push, or null. */
  hookBypass: string | null;
}

export function analyzeGitCommand(command: string): GitCommandShape {
  const c = stripQuoted(command);
  const isBroadAdd = BROAD_ADD_RE.test(c);
  const isCommitAll = COMMIT_ALL_RE.test(c);
  const isPush = PUSH_RE.test(c);
  const isCommit = COMMIT_RE.test(c);
  const broadStageScope: GitCommandShape["broadStageScope"] = ADD_ALL_RE.test(c)
    ? "all"
    : isBroadAdd && !ADD_UPDATE_RE.test(c)
      ? "cwd"
      : isBroadAdd || isCommitAll
        ? "tracked"
        : null;
  return {
    isPush,
    isBroadStage: isBroadAdd || isCommitAll,
    isCommit,
    isBroadAdd,
    isCommitAll,
    broadStageScope,
    hookBypass: detectHookBypass(c, isCommit || isPush),
  };
}

// ── Hook bypass (M2) ─────────────────────────────────────────────────────────
//
// The repo's pre-commit/pre-push hooks ARE the gate for every contributor; a
// model reaching for `--no-verify` turns the gate off for itself. Detected on
// the quote-stripped command, clause by clause, so a commit MESSAGE that
// mentions `--no-verify` never trips it.

/** `--no-verify` and its unique abbreviations (`--no-ver` is ambiguous with `--no-verbose`). */
const NO_VERIFY_LONG_RE = /^--no-veri(?:f(?:y)?)?$/;
/** git commit short options that take a value — letters after them are the value, not flags. */
const COMMIT_VALUE_FLAGS = new Set(["m", "F", "C", "c", "t"]);
/** Optional ATTACHED value (`-S<keyid>`, `-u<mode>`): the rest of the cluster is the value. */
const COMMIT_ATTACHED_VALUE_FLAGS = new Set(["S", "u"]);

function gitSubcommandTokens(clause: string): { sub: string; args: string[]; globals: string[] } | null {
  const tokens = clause
    .trim()
    .split(/[ \t]+/)
    .filter(Boolean);
  const gitIdx = tokens.findIndex((t) => t === "git" || t.endsWith("/git") || t.toLowerCase() === "git.exe");
  if (gitIdx < 0) return null;
  const globals: string[] = [];
  let j = gitIdx + 1;
  while (j < tokens.length && tokens[j]!.startsWith("-")) {
    const flag = tokens[j]!;
    globals.push(flag);
    if (GIT_GLOBAL_FLAGS_WITH_ARG.has(flag) && j + 1 < tokens.length) globals.push(tokens[++j]!);
    j++;
  }
  if (j >= tokens.length) return null;
  return { sub: tokens[j]!.toLowerCase(), args: tokens.slice(j + 1), globals };
}

function commitShortClusterSkipsVerify(token: string): { noVerify: boolean; takesNext: boolean } {
  const letters = token.slice(1);
  for (let k = 0; k < letters.length; k++) {
    const ch = letters[k]!;
    if (ch === "n") return { noVerify: true, takesNext: false };
    if (COMMIT_VALUE_FLAGS.has(ch)) return { noVerify: false, takesNext: k === letters.length - 1 };
    if (COMMIT_ATTACHED_VALUE_FLAGS.has(ch)) return { noVerify: false, takesNext: false };
  }
  return { noVerify: false, takesNext: false };
}

function detectHookBypass(quoteStripped: string, isCommitOrPush: boolean): string | null {
  for (const clause of quoteStripped.split(/[|&;\n]+/)) {
    const shape = gitSubcommandTokens(clause);
    if (!shape) continue;
    const hooksPathOverride = shape.globals.some((g, idx) => {
      const value = g === "-c" ? (shape.globals[idx + 1] ?? "") : "";
      return /^core\.hookspath=/i.test(value);
    });
    if (shape.sub === "config") {
      const writesHooksPath = shape.args.some((a, idx) => {
        if (!/^core\.hookspath$/i.test(a)) return false;
        const rest = shape.args.slice(idx + 1);
        const reads = shape.args.some((x) => /^--(?:get|get-all|get-regexp|list|show-origin)$/.test(x));
        const unsets = shape.args.some((x) => /^--unset(?:-all)?$/.test(x));
        return unsets || (!reads && rest.length > 0);
      });
      if (writesHooksPath) return "`git config core.hooksPath …` (re-points or removes the repo's hooks)";
      continue;
    }
    if (shape.sub !== "commit" && shape.sub !== "push") continue;
    if (hooksPathOverride) return `\`git -c core.hooksPath=… ${shape.sub}\` (skips the repo's hooks)`;
    if (/(?:^|[ \t])(?:export[ \t]+)?HUSKY(?:=0\b|_SKIP_HOOKS=(?:1|true)\b)/.test(clause))
      return `\`HUSKY=0 git ${shape.sub}\` (disables the husky hooks)`;
    let skipNext = false;
    for (const arg of shape.args) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (arg === "--") break;
      if (NO_VERIFY_LONG_RE.test(arg)) return `\`git ${shape.sub} --no-verify\``;
      // `-n` means --no-verify only for commit; for push it is --dry-run.
      if (shape.sub === "commit" && /^-[a-zA-Z]+$/.test(arg)) {
        const r = commitShortClusterSkipsVerify(arg);
        if (r.noVerify) return "`git commit -n` (short for --no-verify)";
        skipNext = r.takesNext;
      }
    }
  }
  // `export HUSKY=0` in an earlier clause still disables hooks for the commit.
  if (isCommitOrPush && /(?:^|[ \t;&|\n])export[ \t]+HUSKY=0\b/.test(quoteStripped))
    return "`export HUSKY=0` before a commit/push (disables the husky hooks)";
  return null;
}

export interface HookBypassBlockResult {
  blocked: boolean;
  message: string;
}

/** Refuse a hook-bypassing commit/push. User escape hatch: MUONROI_ALLOW_HOOK_BYPASS=1. */
export function checkHookBypass(shape: GitCommandShape): HookBypassBlockResult {
  if (!shape.hookBypass || process.env.MUONROI_ALLOW_HOOK_BYPASS === "1") return { blocked: false, message: "" };
  return {
    blocked: true,
    message:
      `refusing ${shape.hookBypass} — the repository's git hooks are its commit/push gate and are not skipped by the agent. ` +
      "Run the command without the bypass and fix whatever the hook reports. If the user explicitly wants the hooks skipped, they approve it in the safety prompt.",
  };
}

// ─── History/ref-writing subcommand detector (autoCommit-disabled gate) ────
//
// `analyzeGitCommand`'s isCommit/isPush are loose "does the word appear
// somewhere in this clause" regexes over the QUOTE-STRIPPED command — good
// enough for the push-gate/staging-warning features they drive, but
// bypassable two ways a refuter found (round 2):
//   1. `stripQuoted` blanks ANY quoted substring, so `sh -c "git commit -am x"`
//      becomes `sh -c ""` before the regex ever runs — the whole invocation
//      vanishes.
//   2. They only recognize `commit`/`push`; `git merge`, `cherry-pick`,
//      `rebase --continue`, `am`, `revert`, `commit-tree`, `update-ref`,
//      `tag`, `pull`, and a user's own alias (`git ci` -> commit) all write
//      history or refs just as much and were never classified at all.
//
// Round 3: string parsing of an arbitrary shell command line is an arms race
// (a refuter kept finding new ways to say "git" without the literal token
// `git`) — this detector is now a defense-in-depth EARLY warning, not the
// sole guarantee; `git-effect-guard.ts` is the real backstop (it snapshots
// refs and undoes any it did not expect, regardless of how the command spelled
// "git"). This detector still matters for `push` specifically — a push
// cannot be undone once the remote has it, so it must still be caught
// BEFORE execution. Round-3 additions:
//   3. `\git` (a literal backslash before the word, the standard way to
//      bypass a shell alias/function of the same name) didn't match the bare
//      token `git`.
//   4. `git${IFS}commit` / `git$IFS commit` — `$IFS` is the shell's field
//      separator variable; gluing it into a word with no literal whitespace
//      still splits into two words at RUN time, but a naive whitespace split
//      never saw two tokens.
//   5. `-c alias.<x>=<v>` DEFINED on the same command line was never looked
//      up — only a persisted `git config --get alias.<word>` was checked, so
//      an inline, never-persisted alias definition sailed through.
//   6. `echo commit | xargs git` — the actual subcommand comes from stdin at
//      run time, invisible to any static scan; must be blocked
//      conservatively UNLESS the command line itself already shows a
//      concrete (and safe) subcommand right after `git` in that xargs
//      invocation (`xargs git log` — "log" is fixed text, only the per-line
//      argument comes from stdin).
//   7. FALSE POSITIVE fix: `git tag` with no arguments, or only `-l`/
//      `--list`/`-n`/`-v`, lists/inspects tags — it does not create one.
//
// This detector is deliberately separate from `analyzeGitCommand` (used only
// by the autoCommit-disabled bash-tool gate, builtin-shell-preflight.ts) rather than a
// patch to it, because it makes an opposite, INTENTIONALLY more paranoid
// tradeoff: it scans the RAW command — quotes included — so a `git` token
// hidden inside a `sh -c`/`bash -c`/`eval "..."` string argument is still
// found (the same reason it can also flag an `echo "... git commit ..."` that
// never actually invokes git; accepted, since this only fires when a project
// has explicitly disabled auto-commit and a false block is recoverable — the
// user can just ask again — while a silent bypass is not).
//
// Unlike the loose "word appears somewhere" regexes, the subcommand is found
// by tokenizing and taking the FIRST non-flag token after `git` (skipping
// global flags, including the two-token forms `-c <k>=<v>` / `-C <dir>`) —
// this is what fixes the `git log --grep push` false positive structurally:
// "push" two tokens later than the subcommand slot is never inspected.
export const GIT_GLOBAL_FLAGS_WITH_ARG = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);
