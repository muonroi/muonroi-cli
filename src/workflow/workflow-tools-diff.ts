/**
 * One job: the implementation diff the verify council reads — `git diff HEAD`
 * minus the FLOW host's own state trees.
 */

import { execFileSync } from "node:child_process";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { canonicalize } from "../tools/write-scope.js";
import { planningRoot } from "./paths.js";

/**
 * Pathspec excludes (relative to the git toplevel, forward slashes) for the FLOW host's OWN state
 * trees: the resolved planning root (`.planning`, `.muonroi-flow/planning`, or a `MUONROI_STATE_DIR` /
 * `stateDir` override) and `.muonroi-flow/`. Those edits are host bookkeeping, not the task's work, so
 * they must not reach the verify council as "the implementation". A tree outside the repo needs no
 * exclude. Returns [] when the toplevel cannot be resolved.
 */
export function flowStateExcludePathspecs(cwd: string): string[] {
  // cwd's location inside the repo as git spells it ("" at the top, "sub/" below). Every root is
  // measured from cwd and re-anchored on this prefix; git's absolute toplevel is NEVER compared with
  // a node path: the two spell the same directory differently (macOS /var vs /private/var, the
  // Windows runner's 8.3 RUNNER~1 vs runneradmin), which made every root look outside the repo and
  // dropped all excludes (ci-matrix macOS + windows, 2026-11-11, implementation-diff.test.ts).
  let prefix: string;
  try {
    prefix = execFileSync("git", ["rev-parse", "--show-prefix"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    console.error(`[flow] verify-council git prefix lookup failed: ${(err as Error).message}`);
    return [];
  }
  const roots = new Set<string>();
  try {
    roots.add(planningRoot(cwd));
  } catch (err) {
    console.error(`[flow] verify-council planning root lookup failed: ${(err as Error).message}`);
  }
  roots.add(join(cwd, ".muonroi-flow"));
  const base = canonicalize(cwd);
  const excludes = new Set<string>([":(top,exclude).muonroi-flow"]);
  for (const root of roots) {
    const rel = relative(base, canonicalize(root));
    if (isAbsolute(rel)) continue; // another drive: outside the repo
    const fromTop = posix.normalize(prefix + rel.split(sep).join("/"));
    // The repo itself, or outside it: nothing in the diff can live there.
    if (fromTop === "." || fromTop === ".." || fromTop.startsWith("../")) continue;
    excludes.add(`:(top,exclude)${fromTop}`);
  }
  return [...excludes];
}

/**
 * Best-effort implementation diff for the verify council: `git diff HEAD` minus the FLOW host's own
 * state trees (see `flowStateExcludePathspecs`). Never throws. A capture failure returns a non-empty
 * marker, NOT "": an empty diff tells the council the plan changed no files (analysis deliverable),
 * which would be a false claim about an implementation whose diff merely could not be read.
 */
export function readImplementationDiff(cwd: string): string {
  try {
    const excludes = flowStateExcludePathspecs(cwd);
    const args = ["diff", "HEAD", ...(excludes.length ? ["--", ":(top)", ...excludes] : [])];
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[flow] verify-council diff capture failed: ${message}`);
    return `(implementation diff unavailable: git diff failed: ${message.split("\n")[0]})`;
  }
}
