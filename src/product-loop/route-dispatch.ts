/**
 * Route a `/ideal` invocation: subcommands go to their handler; `start` picks
 * Mode C (explicit `--maintain` or a verify recipe), the forced council path
 * (sufficiency gaps on a greenfield folder), the hot path (existing repo or
 * complexity=low) or the full council path.
 *
 * One job: choose the path. Each path lives in its own module.
 */
import type { StreamChunk } from "../types/index.js";
import type { ProductLoopOptions, ProductLoopResult, RunIdSink } from "./product-loop-options.js";
import { runHotPath } from "./run-hot-path.js";
import { runReview, runStatus } from "./run-inspect.js";
import { runMaintain } from "./run-maintain.js";
import { runResume } from "./run-resume.js";
import { runStart } from "./run-start.js";
import { runAbort, runShip } from "./run-terminal-commands.js";

export async function* dispatchProductLoop(
  opts: ProductLoopOptions,
  sub: NonNullable<ProductLoopOptions["subcommand"]>,
  runIdSink: RunIdSink,
): AsyncGenerator<StreamChunk, ProductLoopResult, unknown> {
  switch (sub) {
    case "status":
      return yield* runStatus(opts);
    case "review":
      return yield* runReview(opts);
    case "resume":
      return yield* runResume(opts, runIdSink);
    case "abort":
      return yield* runAbort(opts);
    case "ship":
      return yield* runShip(opts);
    default: {
      // Mode C dispatch — see .planning/MAINTAIN-MODE.md "Trigger mechanism".
      //   1. Explicit --maintain     → Mode C (strongest signal; wins over --force-council)
      //   2. Explicit --new          → Mode A (skip recipe detection)
      //   3. --force-council         → Mode A (user explicitly wants the full Council/loop)
      //   4. Auto-detect: verify recipe present in cwd → Mode C
      //   5. Otherwise               → Mode A
      if (opts.mode === "maintain") {
        return yield* runMaintain(opts, runIdSink);
      }
      // `--force-council` must bypass the recipe auto-detect. Without this,
      // ANY recipe-bearing repo (package.json/*.csproj/…) routes to runMaintain
      // here — BEFORE the forceCouncil checks below (:189 / :197) are ever
      // reached — so `/ideal --force-council` in an existing project was silently
      // downgraded to maint-edit (observed: route-decision forceCouncil:false,
      // path:maintain). Explicit --maintain above still wins over --force-council.
      //
      // complexity==="high" ALSO bypasses the recipe auto-detect. An
      // architectural change (migration, SDK removal, subsystem rewrite) in a
      // recipe-bearing repo must still earn the full Council — the very intent
      // the complexity gate at :196-207 (and comment :188-195) documents. Before
      // this guard, that gate was dead code for any repo with a verify recipe
      // (real orchestrator ALWAYS wires detectVerifyRecipe), so a high-complexity
      // /ideal was silently downgraded to maint-edit and jumped straight to Edit
      // with no debate (observed: route-decision complexity:high path:maintain).
      if (opts.mode !== "new" && !opts.flags.forceCouncil && opts.complexity !== "high" && opts.detectVerifyRecipe) {
        try {
          const recipe = await opts.detectVerifyRecipe();
          if (recipe) {
            return yield* runMaintain(opts, runIdSink);
          }
        } catch {
          // Detection failure is non-fatal — fall through to Mode A.
        }
      }

      // C1 — Existing-repo bypass. The sufficiency gate below was tuned for
      // greenfield: a vague "todo app" prompt with no folder MUST go to
      // Council so AskCard can pin productType / audience / stack before
      // any scaffolding. But when /ideal runs inside a non-empty folder,
      // those answers are derivable from the source (manifests, dirs, deps)
      // — forcing the user through 6 AskCards is the regression session
      // e2660a052918 demonstrated. Skip the sufficiency gate (and prefer
      // hot-path over full Council for medium complexity) when the cwd is
      // an existing project AND the caller hasn't explicitly forced council.
      //
      // forceCouncil=true still wins — user can opt back into the full
      // Council pipeline when they actually want it (e.g. architectural
      // change to an existing repo).
      const existingRepoBypass = await detectExistingRepoBypass(opts);
      const hasGaps = !!(opts.sufficiencyMissing && opts.sufficiencyMissing.length > 0);
      if (hasGaps && !existingRepoBypass) {
        const forcedOpts: ProductLoopOptions = {
          ...opts,
          flags: { ...opts.flags, forceCouncil: true },
        };
        return yield* runStart(forcedOpts, runIdSink);
      }
      // Existing repo + complexity≠high + well-specified → hot-path. The leader
      // can grep the source instead of interviewing the user. Two things still
      // warrant the full Council/interview path: an architectural change
      // (complexity=high / heavy), OR a request the model flagged as
      // UNDERSPECIFIED (needsClarification) — a standard task missing a target
      // or design decision must be clarified before code. A `quick`
      // (complexity=low) task always hot-paths (handled below) even when
      // underspecified: a trivial ask never earns an interview.
      if (
        existingRepoBypass &&
        opts.complexity !== "high" &&
        !(opts.needsClarification && opts.complexity !== "low") &&
        !opts.flags.forceCouncil
      ) {
        return yield* runHotPath(opts, runIdSink);
      }
      if (opts.complexity === "low" && !opts.flags.forceCouncil) {
        return yield* runHotPath(opts, runIdSink);
      }
      return yield* runStart(opts, runIdSink);
    }
  }
}

/**
 * C1 — Decide whether the existing-repo bypass should fire for THIS run.
 *
 * Returns true when `cwd` contains source code or a manifest (any of:
 * package.json, Cargo.toml, go.mod, pyproject.toml, *.csproj, *.sln,
 * Directory.Build.props, or a top-level source file). False when the
 * folder is empty / probe fails — in which case the original gating
 * (Council for vague greenfield prompts) takes over.
 *
 * Sync probe, no I/O retry. `forceCouncil` overrides this gate at the
 * call site — when the user explicitly asks for Council we honor it
 * even on an existing repo (e.g. "rearchitect this codebase").
 */
async function detectExistingRepoBypass(opts: ProductLoopOptions): Promise<boolean> {
  if (opts.flags?.forceCouncil) return false;
  const cwd = opts.cwd ?? process.cwd();
  try {
    const { detectExistingProject } = await import("./discovery-detection.js");
    const det = await detectExistingProject(cwd);
    return det.classification !== "greenfield";
  } catch {
    // Detection failure is non-fatal — fall back to the original gating.
    return false;
  }
}
