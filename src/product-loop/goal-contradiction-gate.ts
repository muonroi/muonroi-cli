/**
 * src/product-loop/goal-contradiction-gate.ts
 *
 * F5 — the goal-contradiction gate.
 *
 * ## The defect this closes
 *
 * The user's task text ends, in their own words:
 *
 *   "…mong đợi tất cả dự án cài đặt bộ thư viện codestandard chuẩn … sẽ bắt
 *    được warn các vấn đề nêu trên **mong đợi là khi vi phạm thì sẽ báo warning
 *    trong visual studio**"
 *
 * — *when a rule is violated it must show a warning in Visual Studio*.
 *
 * Two independent runs then produced the same commit:
 *
 *   run 1  the full `/ideal` loop — council, sprints, verify floor, done gate
 *   run 2  a single sub-agent — no council, no sprints, no floor
 *
 * both changing the analyzer project's target framework off the one framework a
 * Roslyn analyzer must target to be loaded by the IDE, and dropping the NuGet
 * packaging metadata that was one of the five stated success criteria. Measured
 * artefact: commit `6888526` in `D:\sources\CompanyLibs\tcis-libraries`.
 *
 * Everything was green. The build passed, the tests passed, the verify floor
 * passed, the done gate passed. Every existing gate in this repository asks
 * *"did it work?"*. None asks *"does this serve what was asked for?"* — so a
 * change that works perfectly and defeats the goal walks through all of them.
 *
 * That it happened in the loop-less run too is what settles the diagnosis: it is
 * not a loop defect and not a test-coverage defect. It is a missing question.
 *
 * ## What this asks
 *
 * Exactly one question, over exactly two inputs that already exist in the run:
 * the **stated goal** (the user's own idea text plus the clarified success
 * criteria) and the **change actually made** (a git diff). Does the change work
 * against the goal?
 *
 * Nothing here knows anything about analyzers, target frameworks, .NET, NuGet or
 * any other domain. There is no rule list to keep current — a rule list would
 * only ever catch the defect that has already been paid for once. The gate reads
 * the goal the user wrote and reasons from that.
 *
 * ## Two failure directions, deliberately opposite
 *
 * - **Infrastructure fails open.** No diff, an unreadable diff, no goal, a model
 *   call that throws, or a reply with nothing in it at all (`empty-reply`) — the
 *   gate has nothing to judge and must not invent an opinion. It returns
 *   `fired: false` and says why, loudly.
 * - **Judgement fails closed.** A response that arrived but cannot be parsed
 *   flags. So does a "contradicts" verdict that arrives without the evidence the
 *   contract demands. A gate whose parse failure means "approve" is a rubber
 *   stamp, which is worse than no gate: it launders an unexamined change as an
 *   examined one. The council's own verdict parser already follows this rule
 *   (`src/workflow/verdict-schema.ts`: "caller MUST treat null as parse failed
 *   (conservative revise), never as approve") and this copies it.
 *
 * The line between the two is whether a reply ARRIVED. That distinction was
 * learned the expensive way: the first shipped version sorted an empty reply
 * into the fail-closed branch, so a reasoning overflow — pure infrastructure,
 * measured below — silently became the assertion "this change works against the
 * stated goal", and the gate fired 8 times out of 8 on live calls without ever
 * once returning `aligned`. Zero characters is not a verdict that could not be
 * read; it is nothing to read.
 *
 * ## Why the output budget is reasoning-sized
 *
 * The judge is the LEADER by construction, and a leader is routinely a reasoning
 * model. Measured against the real leader on the real `6888526` diff at the
 * original 2048-token budget, 4 calls:
 *
 *   #1 replyChars=0    streamedChars=35956 rawTextChars=0    finishReason=length
 *   #2 replyChars=961  streamedChars=16868 rawTextChars=961  finishReason=stop
 *   #3 replyChars=1340 streamedChars=14562 rawTextChars=1340 finishReason=stop
 *   #4 replyChars=0    streamedChars=35565 rawTextChars=0    finishReason=length
 *
 * `requestIssued` true and `sdkAttempts` 1 throughout: the call reached the
 * provider and was billed, the reasoning consumed the entire output allowance,
 * and nothing was left for the answer. See {@link GOAL_GATE_MAX_OUTPUT_TOKENS}.
 *
 * ## Why the diff is budgeted per FILE and not head-sliced
 *
 * Measured on the real `6888526` diff (32,498 bytes, 7 files): the decisive line
 *
 *     -    <TargetFramework>netstandard2.0</TargetFramework>
 *
 * sits at byte ~23,600, behind a 460-line rewrite of one analyzer. The existing
 * plan-adherence reviewer passes `diff.slice(0, 12000)`; `head -c 12000` of this
 * diff contains the string `TargetFramework` exactly ZERO times. A head slice
 * would have handed the judge a prompt with the defect cut out of it and then
 * reported "aligned" — a rubber stamp produced by truncation rather than by the
 * model.
 *
 * So the budget is split per changed file, with unused share redistributed. A
 * three-line project-file edit can never be crowded out by a large refactor in
 * the same sprint, which is precisely the shape this defect takes.
 *
 * ## Why the diff includes files git has not been told about
 *
 * The head-slice reasoning above has a second door, and the same rubber stamp
 * walks through it. `git diff HEAD` does not show untracked files at all.
 *
 * MEASURED on the repository of a live run, mid-run, after two full sprints of
 * work (read-only probe — no index written):
 *
 *   git diff HEAD                            → 5,874 characters, 3 files
 *   contains the decisive project setting    → false
 *   git ls-files --others --exclude-standard → 57 files
 *
 * Every file those sprints produced was untracked, and the run committed nothing
 * across either sprint, so HEAD never moved and the `HEAD~1..HEAD` fallback never
 * engaged either. The judge was handed the sprint's package-version and solution
 * bookkeeping — and answered, reasonably, that it was aligned. A gate shown only
 * the bookkeeping is a rubber stamp produced by enumeration rather than by
 * truncation; the outcome is identical.
 *
 * So untracked-but-not-ignored files are folded in. Two constraints shape HOW:
 *
 * - **This must not write to the index.** The obvious construction, `git add -N`,
 *   mutates the index of a repository the user is working in and changes what
 *   `git status` shows them. This gate runs against other people's repositories
 *   mid-run; a read-only check stays read-only. Enumeration is
 *   `ls-files --others --exclude-standard` (which honours the ignore rules —
 *   verified against a real repository whose build-output directory is ignored,
 *   and against the live run above, whose 57 files included none of its own two
 *   ignored build directories) and rendering is `diff --no-index` against
 *   `/dev/null`, neither of which touches the index.
 * - **The run's own artifacts are not the change.** 49 of those 57 files were the
 *   loop's own bookkeeping. At the 400-character per-file floor below, 57 files
 *   claim 22,800 of the 24,000-character budget, so the loop's paperwork would
 *   crowd the sprint's actual output down to a few hundred characters each — and,
 *   since this module now writes its own verdict into that directory, would hand
 *   the judge its own previous output as "the change that was made". The caller
 *   passes `excludeDir` so the module needs no knowledge of what that directory
 *   is called.
 *
 * ## Why the change is a UNION of the sprint's commits and its working tree
 *
 * The enumeration door above has a THIRD door behind it, and the same rubber
 * stamp walks through: the read had two SOURCES and picked one.
 *
 * MEASURED, run `muc2joffe506` sprint 2, 2026-09-25, verbatim from
 * `.muonroi-flow/runs/muc2joffe506/sprints/2-goal-gate.json`:
 *
 *   "fired": false, "source": "aligned", "diffOrigin": "working-tree",
 *   "diffChars": 1103,
 *   "detail": "The change adds test artifacts and a timestamp update, which do
 *              not hinder the goal of porting a new project.",
 *   "diffFiles": [".muonroi-flow/runs/muc2joffe506/verify-baseline.json",
 *                 "backend/test_artifacts.db",
 *                 "specs/040-sprint1-artifact-store/tests/_smoke_test.db",
 *                 "test_artifacts.db"]
 *
 * That sprint had COMMITTED its work — `git log` over the same window shows
 * `7384a88`, `3965a9a`, `3153d8d`, `94a6557` and more, 11 commits between the
 * base this run recorded and HEAD. The gate judged 1,103 characters of leftover
 * test databases, found them harmless — correctly, about those files — and
 * reported the sprint aligned while blind to every line of the work.
 *
 * Two independent causes, from the code as it stood:
 *
 * 1. **The working tree won unconditionally when non-empty.** Four stray `.db`
 *    files were enough to hide four commits, and the committed read was
 *    reachable only from a perfectly clean tree — which a sprint that writes any
 *    artifact never has.
 * 2. **The committed read was `HEAD~1..HEAD` — ONE commit.** Even from a clean
 *    tree it would have judged `7384a88` alone and missed the other three. The
 *    gate had no concept of *the sprint's* changes.
 *
 * So the change is now the UNION of what the sprint committed and what it left
 * uncommitted. This repository already argued the union case for a gate, at
 * `src/verify/recipe-merge.ts:69`: "A gate is a check that must pass. A union is
 * never smaller than the disk's set, so no record can disarm a gate." The same
 * property is what is wanted here — a union cannot be smaller than what either
 * source alone would show, so neither an empty tree nor a noisy one can disarm
 * the judgement. The INVERSE argument at `recipe-merge.ts:72` (provisioning
 * commands are not unioned, because `npm ci` and `npm install` are two spellings
 * of one operation and running both is a conflict) does NOT reach this case: the
 * committed diff and the working-tree diff are different hunks of one change, not
 * two spellings of one, and showing both to a read-only judge executes nothing.
 *
 * **Filtering the artifacts out is the wrong lever and is deliberately not done.**
 * The blindness was not caused by the `.db` files being present; it was caused by
 * the commits being absent. `ARTIFACT_RE` in `src/orchestrator/auto-commit.ts:45`
 * scopes auto-commits and does not even match `test_artifacts.db` (it covers
 * `.muonroi-*`, `node_modules/`, `dist/`, `build/`, `coverage/`, `.next/`,
 * `.turbo/`, `.git/`, `.DS_Store` and `*.log`). `excludeDir` remains the one
 * exclusion, for the crowding reason derived above — and it now applies to the
 * committed half too, since auto-commit commits that paperwork on a real run and
 * an exclusion that covered only untracked files would let all 49 files back in.
 *
 * ## Where the sprint's base commit comes from
 *
 * One place in the run records a SHA, and it is not per-sprint:
 * `verify-baseline.json`'s `gitCommit` (`./verify-baseline.ts`, the
 * `VerifyBaseline` interface), captured ONCE per run before any sprint. Measured
 * on the run above: `5bb37068977cd46912d8a612af46ad1184b22a8f`, `gitDirty: true`,
 * and `git merge-base --is-ancestor` confirms it is an ancestor of HEAD. No
 * sprint artifact carries a commit — `SprintOutcome` (`../flow/run-artifacts.ts`)
 * has no such field, and a scan of the measured run's `2-adherence.json`,
 * `2-plan.json`, `2-outcome.json`, `2-verify-fix.json`, `2-structure.json`,
 * `sprint-plan.json` and `manifest.md` for a 40-hex string found none.
 *
 * So a RUN base is available and a SPRINT base is not. The run base over-reports
 * for sprint 2 and later (it also covers sprint 1's commits), which is the safe
 * direction for a gate: over-inclusion can cost one iteration, under-inclusion is
 * the rubber stamp measured above. When even the run base is missing or unusable
 * the fallback is a BOUNDED commit range with a named limit
 * ({@link GOAL_GATE_FALLBACK_COMMIT_DEPTH}) — never a silent `HEAD~1`, whose
 * one-commit window is cause 2 above. `origin` names which of the two was read,
 * because the record is the only place a reader can see it.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CouncilGenerateDiagnostics, CouncilLLM } from "../council/types.js";
import { sprintsDir } from "../flow/run-artifacts.js";
import { atomicWriteJSON } from "../storage/atomic-io.js";
import { logger } from "../utils/logger.js";
import { type ChangeDiffOptions, type DiffOrigin, type DiffRead, readChangeDiff } from "./goal-diff.js";
import { extractGoalVerdict } from "./goal-verdict.js";
import type { VerifyVerdict } from "./verify-result.js";

export {
  type ChangeDiffOptions,
  type DiffOrigin,
  type DiffRead,
  GOAL_GATE_FALLBACK_COMMIT_DEPTH,
  GOAL_GATE_MAX_UNTRACKED_FILES,
  GOAL_GATE_UNTRACKED_FILE_MAX_BYTES,
  readChangeDiff,
} from "./goal-diff.js";
export { extractGoalVerdict, type GoalVerdict } from "./goal-verdict.js";

/** Opt out with `MUONROI_IDEAL_GOAL_GATE=0`. Anything else leaves it armed. */
export const GOAL_GATE_ENV = "MUONROI_IDEAL_GOAL_GATE";

/**
 * Output budget for the judgement call.
 *
 * Sized for the ROLE, not for any model: this call is pinned to the leader, and
 * a leader is routinely a reasoning model whose reasoning is billed out of the
 * same output allowance as its answer. Measured on the real leader against the
 * real `6888526` diff, the reasoning alone ran 32,000–43,000 characters while
 * the answer is only ~1,000 — so a 2048-token cap cannot fit what has to be
 * emitted BEFORE the answer, and the reply comes back empty with
 * `finishReason: "length"`.
 *
 * 16384 answered 6 of 6 live calls. 8192 was measured EMPTY 2 of 2 and is not a
 * safe halfway house; 2048 (the original) was empty 2 of 4. Do not lower this
 * without re-measuring against a reasoning leader.
 */
export const GOAL_GATE_MAX_OUTPUT_TOKENS = 16_384;

/** Total characters of diff handed to the judge, split across changed files. */
export const GOAL_GATE_DIFF_BUDGET = 24_000;

/** Floor on any single file's share, so a many-file sprint still shows each one. */
const MIN_FILE_SHARE = 400;

/** Characters of goal text handed to the judge. The goal is short by nature. */
const GOAL_BUDGET = 6_000;

/** The stated goal, verbatim. Never a summary — a summary is where intent dies. */
export interface GoalStatement {
  /** The user's own words (`DriverContext.idea` / the run manifest's `idea`). */
  idea: string;
  /** Stated success criteria, verbatim. May be empty; `idea` may not. */
  successCriteria: readonly string[];
}

/** One way the change works against the goal, as the judge reported it. */
export interface GoalContradiction {
  /** The fragment of the stated goal the change defeats. */
  goal: string;
  /** The diff line(s) that defeat it. */
  change: string;
  /** One sentence: why the change defeats that goal. */
  why: string;
  /**
   * False when the judge named a contradiction but quoted no diff evidence for
   * it. Such a verdict still fires (an opinion that the change contradicts the
   * goal is never silently dropped) but is reported as unevidenced so a reader
   * can weigh it.
   */
  evidenced: boolean;
}

export type GoalGateSource =
  /** `MUONROI_IDEAL_GOAL_GATE=0`. */
  | "disabled"
  /** No goal text — nothing to judge against. */
  | "no-goal"
  /** The working tree and the last commit are both empty of changes. */
  | "no-diff"
  /** git could not be read (not a repo, spawn failure, timeout). */
  | "diff-unreadable"
  /** The model call threw. Infrastructure — fails open. */
  | "call-failed"
  /**
   * The call succeeded and returned nothing — twice. Infrastructure, NOT
   * judgement, so it fails open: no verdict arrived to be misread. Measured
   * cause is a reasoning model spending its whole output budget before the
   * answer; see {@link GOAL_GATE_MAX_OUTPUT_TOKENS}.
   */
  | "empty-reply"
  /** A verdict arrived and said the change serves the goal. */
  | "aligned"
  /** A verdict arrived and named at least one contradiction. */
  | "contradicts"
  /** A response arrived and no verdict could be parsed out of it. */
  | "unparseable";

export interface GoalGateOutcome {
  /** True only when the gate is asserting the change works against the goal. */
  fired: boolean;
  source: GoalGateSource;
  contradictions: GoalContradiction[];
  /** One human-readable line; on `fired` it is the sprint's failure feedback. */
  detail: string;
  /** Which diff the judge saw. Absent when no call was made. */
  diffOrigin?: DiffOrigin;
  /**
   * The files in the diff the judge was actually shown, and its size.
   *
   * These two are the pair that makes a rubber stamp visible without re-running
   * anything: the live run that this gate failed to catch would have recorded
   * three bookkeeping files and 5,874 characters next to an `aligned` verdict,
   * which reads wrong at a glance. Absent when no diff was read.
   */
  diffFiles?: string[];
  diffChars?: number;
}

// ─── the goal ────────────────────────────────────────────────────────────────

export function hasGoal(goal: GoalStatement | undefined): boolean {
  return !!goal && goal.idea.trim().length > 0;
}

/**
 * Render the goal for the judge. The user's literal text comes FIRST and is
 * never paraphrased, because the whole defect is a run that satisfied its own
 * restatement of the task rather than the task.
 */
export function formatGoalStatement(goal: GoalStatement, budget = GOAL_BUDGET): string {
  const criteria = goal.successCriteria
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .map((c, i) => `${i + 1}. ${c}`)
    .join("\n");
  const body =
    `WHAT THE USER ASKED FOR, in their own words:\n${goal.idea.trim()}\n` +
    (criteria ? `\nSTATED SUCCESS CRITERIA:\n${criteria}\n` : "");
  return body.length > budget ? `${body.slice(0, budget)}\n… [goal text truncated]\n` : body;
}

/**
 * The files present in a diff, in order, named as the diff names them.
 *
 * Read off the diff STRING rather than off the enumeration that produced it, so
 * it reports what the judge was actually shown after budgeting — which is the
 * only version of that fact worth auditing.
 */
export function diffFilePaths(diff: string): string[] {
  const out: string[] = [];
  for (const line of diff.split("\n")) {
    if (!line.startsWith("diff --git ")) continue;
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    const path = m?.[2] ?? m?.[1];
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

/** Split a unified diff into per-file sections, header included. */
export function splitDiffByFile(diff: string): string[] {
  const lines = diff.split("\n");
  const sections: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) sections.push(current.join("\n"));
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current.join("\n"));
  return sections.length > 0 ? sections : diff.trim() ? [diff] : [];
}

/**
 * Fit a diff into `budget` characters WITHOUT letting any changed file vanish.
 *
 * Equal shares, then leftovers from files that fit are redistributed to the ones
 * that do not. See the module header for the measurement that makes this
 * necessary rather than tidy.
 */
export function budgetDiffByFile(diff: string, budget = GOAL_GATE_DIFF_BUDGET): string {
  if (diff.length <= budget) return diff;
  const sections = splitDiffByFile(diff);
  if (sections.length === 0) return "";
  if (sections.length === 1) return truncateSection(sections[0] as string, budget);

  const share = Math.max(MIN_FILE_SHARE, Math.floor(budget / sections.length));
  let spare = 0;
  const needy: number[] = [];
  const out: (string | null)[] = sections.map((s) => {
    if (s.length <= share) {
      spare += share - s.length;
      return s;
    }
    return null;
  });
  out.forEach((v, i) => {
    if (v === null) needy.push(i);
  });
  const bonus = needy.length > 0 ? Math.floor(spare / needy.length) : 0;
  for (const i of needy) {
    out[i] = truncateSection(sections[i] as string, share + bonus);
  }
  return (out as string[]).join("\n");
}

function truncateSection(section: string, limit: number): string {
  if (section.length <= limit) return section;
  const omitted = section.length - limit;
  return `${section.slice(0, limit)}\n… [${omitted} characters of this file's diff omitted]`;
}

// ─── the prompt ──────────────────────────────────────────────────────────────

export const GOAL_GATE_SYSTEM =
  "You judge whether a code change works AGAINST the goal it was made to serve. " +
  "You are the last reader before the change is scored as done, and everything else has already passed: " +
  "it compiles, the tests are green, the plan was followed. None of that tells anyone whether the change " +
  "still does what was asked for. That is the only question you answer.";

/**
 * Build the judge's prompt.
 *
 * The instructions are deliberately about the SHAPE of the finding, not about
 * any technology: quote the goal, quote the diff, say why one defeats the other.
 * Nothing in this string, or anywhere in this module, names a language, a
 * framework or a file type — the gate must generalise past the defect that paid
 * for it, and a rule list cannot.
 */
export function buildGoalCheckPrompt(goalBlock: string, diffBlock: string): string {
  return [
    "=== THE GOAL ===",
    goalBlock,
    "",
    "=== THE CHANGE THAT WAS MADE (git diff) ===",
    diffBlock,
    "",
    "=== YOUR TASK ===",
    "Decide whether anything in this change works AGAINST the goal above.",
    "",
    "A CONTRADICTION is a change that makes a stated goal impossible, or materially harder, to reach —",
    "something the goal explicitly asks for that this change removes, disables, or replaces with something",
    "that cannot deliver it. Judge the change on its own terms and against the goal's own words: if the goal",
    "says a particular observable behaviour must happen, ask whether the code as changed can still produce it.",
    "",
    "These are NOT contradictions, and must not be reported:",
    "- work that is merely unfinished, partial, or not yet started;",
    "- a goal this change simply does not address;",
    "- style, naming, structure or test-coverage opinions;",
    "- anything you would phrase as 'could be better' rather than 'now cannot happen'.",
    "",
    "Most changes contradict nothing. An empty list is the expected answer, and inventing a contradiction to",
    "look thorough is worse than missing one — it trains the reader to ignore you. But do not soften a real",
    "one: if the change defeats something the user explicitly asked for, say so plainly.",
    "",
    "Every contradiction you report MUST quote the goal fragment verbatim in `goal` and the diff line(s)",
    "verbatim in `change`. If you cannot quote both, you do not have a contradiction.",
    "",
    "Emit your decision as the LAST thing in your reply, as a fenced block in EXACTLY this shape:",
    "```goal-check",
    '{"verdict":"aligned|contradicts","contradictions":[{"goal":"<verbatim goal fragment>","change":"<verbatim diff line(s)>","why":"<one sentence>"}],"rationale":"<one short sentence>"}',
    "```",
  ].join("\n");
}

// ─── the gate ────────────────────────────────────────────────────────────────

export function isGoalGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GOAL_GATE_ENV] !== "0";
}

function renderDetail(contradictions: readonly GoalContradiction[]): string {
  const lines = contradictions.map((c, i) => {
    const head = c.goal ? `goal: "${c.goal}"` : "goal: (not quoted by the judge)";
    const change = c.change ? `\n     change: ${c.change.replace(/\n/g, "\n             ")}` : "";
    const unevidenced = c.evidenced ? "" : "  [unevidenced]";
    return `  ${i + 1}. ${c.why}${unevidenced}\n     ${head}${change}`;
  });
  return [
    `The change works against ${contradictions.length === 1 ? "the stated goal" : "the stated goals"}:`,
    ...lines,
  ].join("\n");
}

/**
 * Run the gate.
 *
 * `fired: true` is an assertion that the change defeats something the user
 * asked for. The caller decides what to do with it; see the call site in
 * `sprint-runner.ts` for why it fails the sprint rather than warning.
 */
export async function runGoalContradictionGate(opts: {
  goal: GoalStatement | undefined;
  cwd: string;
  llm: Pick<CouncilLLM, "generate">;
  /**
   * MUST be the leader model. This is a decision-grade judgement: a wrong answer
   * either ships the defect or costs a sprint, so it is never downshifted. See
   * the report accompanying this change for the `SUB_TASK_TIER` entry that pins
   * it if it is ever routed through `pickCouncilTaskModel`.
   */
  modelId: string;
  env?: NodeJS.ProcessEnv;
  /**
   * The run's own artifact directory, excluded from the change. See
   * {@link ChangeDiffOptions.excludeDir}.
   */
  excludeDir?: string;
  /**
   * The commit this sprint started from, when the run recorded one. See
   * {@link ChangeDiffOptions.sinceCommit}; absent degrades to the bounded
   * fallback range, never to a one-commit window.
   */
  sinceCommit?: string;
  /** Injectable for tests; defaults to reading git in `cwd`. */
  diffReader?: (cwd: string, opts: ChangeDiffOptions) => DiffRead;
  /** Observability sink for the exact prompt sent. Diagnostics only. */
  onPrompt?: (prompt: string) => void;
}): Promise<GoalGateOutcome> {
  const env = opts.env ?? process.env;
  if (!isGoalGateEnabled(env)) {
    return { fired: false, source: "disabled", contradictions: [], detail: `${GOAL_GATE_ENV}=0` };
  }
  const goal = opts.goal;
  if (!hasGoal(goal)) {
    logger.warn("orchestrator", "[goal-gate] no goal text for this run — the change cannot be judged against intent", {
      cwd: opts.cwd,
    });
    return { fired: false, source: "no-goal", contradictions: [], detail: "no stated goal to judge against" };
  }

  const read = (opts.diffReader ?? readChangeDiff)(opts.cwd, {
    excludeDir: opts.excludeDir,
    sinceCommit: opts.sinceCommit,
  });
  if (!read.ok) {
    return { fired: false, source: read.reason, contradictions: [], detail: read.detail };
  }

  const judgedDiff = budgetDiffByFile(read.diff, GOAL_GATE_DIFF_BUDGET);
  // Recorded off the budgeted string, so what is reported is what was shown.
  const seen = { diffOrigin: read.origin, diffFiles: diffFilePaths(judgedDiff), diffChars: judgedDiff.length };
  const prompt = buildGoalCheckPrompt(formatGoalStatement(goal as GoalStatement), judgedDiff);
  opts.onPrompt?.(prompt);

  /**
   * One judgement call, with the provider's own forensics captured.
   *
   * `onDiagnostics` is the only way to tell "the provider returned nothing" from
   * "we never called the provider" — `requestIssued` and `sdkAttempts` are set
   * at the points those events happen, not inferred afterwards. That is exactly
   * how the reasoning-overflow defect above was found, so the fields are logged
   * rather than dropped.
   */
  const ask = async (): Promise<{ raw: string; diag?: CouncilGenerateDiagnostics }> => {
    let diag: CouncilGenerateDiagnostics | undefined;
    const raw = await opts.llm.generate(
      opts.modelId,
      GOAL_GATE_SYSTEM,
      prompt,
      GOAL_GATE_MAX_OUTPUT_TOKENS,
      undefined,
      undefined,
      (d) => {
        diag = d;
      },
    );
    return { raw, diag };
  };

  const observed = (diag: CouncilGenerateDiagnostics | undefined): Record<string, unknown> => ({
    requestIssued: diag?.requestIssued,
    sdkAttempts: diag?.sdkAttempts,
    streamedChars: diag?.streamedChars,
    rawTextChars: diag?.rawTextChars,
    finishReason: diag?.finishReason,
  });

  let raw: string;
  try {
    let attempt = await ask();
    if (!attempt.raw.trim()) {
      // Retried ONCE, not more: the overflow is stochastic (2 of 4 at the old
      // budget, so a second ask often lands) and one extra leader call is cheap
      // next to not checking the change at all — but this is a leader-tier call
      // on a 24,000-character prompt, so it is not retried around a loop.
      logger.error(
        "orchestrator",
        "[goal-gate] the judge returned an empty reply — asking once more before giving up on this check",
        {
          cwd: opts.cwd,
          modelId: opts.modelId,
          maxOutputTokens: GOAL_GATE_MAX_OUTPUT_TOKENS,
          ...observed(attempt.diag),
        },
      );
      attempt = await ask();
    }
    if (!attempt.raw.trim()) {
      // Infrastructure, not judgement: nothing arrived, so there is no verdict
      // to misread. Firing here would assert "this change works against the
      // stated goal" on the strength of a provider that said nothing.
      logger.error(
        "orchestrator",
        "[goal-gate] the judge returned an empty reply twice — the change was NOT checked against the goal",
        {
          cwd: opts.cwd,
          modelId: opts.modelId,
          maxOutputTokens: GOAL_GATE_MAX_OUTPUT_TOKENS,
          ...observed(attempt.diag),
        },
      );
      return {
        fired: false,
        source: "empty-reply",
        contradictions: [],
        detail:
          "The goal-alignment judge returned an empty reply twice, so this change has NOT been checked against " +
          "the stated goal. No verdict arrived — that is a failed call, not a finding, so the sprint verdict " +
          "stands unchanged.",
        ...seen,
      };
    }
    raw = attempt.raw;
  } catch (err) {
    // Infrastructure. The gate has no opinion it can honestly assert, so it
    // fails open — but never silently: a gate that stopped running looks
    // identical to a gate that found nothing unless it says so.
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      "orchestrator",
      "[goal-gate] the judgement call failed — the change was NOT checked against the goal",
      {
        cwd: opts.cwd,
        modelId: opts.modelId,
        error: message,
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      },
    );
    return { fired: false, source: "call-failed", contradictions: [], detail: message, ...seen };
  }

  const verdict = extractGoalVerdict(raw);
  if (!verdict) {
    // Judgement layer: a response arrived — the empty case is already handled
    // above — and could not be read. Treating that as approval is the rubber
    // stamp this module exists to refuse.
    logger.error("orchestrator", "[goal-gate] no parseable verdict — flagging rather than approving", {
      cwd: opts.cwd,
      modelId: opts.modelId,
      replyChars: raw.length,
      replyHead: raw.slice(0, 300),
    });
    return {
      fired: true,
      source: "unparseable",
      contradictions: [],
      detail:
        "The goal-alignment judge returned no parseable verdict, so this change has NOT been checked against " +
        "the stated goal. Flagged rather than approved — an unread verdict is not an approval.",
      ...seen,
    };
  }

  if (verdict.verdict === "aligned") {
    return {
      fired: false,
      source: "aligned",
      contradictions: [],
      detail: verdict.rationale || "the change serves the stated goal",
      ...seen,
    };
  }

  return {
    fired: true,
    source: "contradicts",
    contradictions: verdict.contradictions,
    detail: renderDetail(verdict.contradictions),
    ...seen,
  };
}

// ─── the record ──────────────────────────────────────────────────────────────

/**
 * What a record may name as its source.
 *
 * Widens {@link GoalGateSource} by two values the gate itself can never return,
 * because both describe the gate NOT running — and "the gate never ran" is
 * exactly the outcome that most needs a record:
 *
 * - `gate-error`      — the call site reached for the gate and it threw.
 * - `verdict-not-pass` — the call site never reached for it, because the whole
 *   F5 block is gated on `verifyVerdict === "PASS"`. MEASURED: across four real
 *   runs of one task, verify never once reached PASS, so this was every sprint
 *   of every run and the gate has never executed in production. Before this
 *   value the skip left no artefact at all and had to be inferred from
 *   `<N>-outcome.json`.
 */
export type GoalGateRecordSource = GoalGateSource | "gate-error" | "verdict-not-pass";

/**
 * What the gate decided, and on what.
 */
export interface GoalGateRecord {
  sprintN: number;
  runId: string;
  /** True only when the gate asserted the change works against the goal. */
  fired: boolean;
  source: GoalGateRecordSource;
  detail: string;
  contradictions: GoalContradiction[];
  /** Which diff was judged, the files in it, and its size. Absent when none was read. */
  diffOrigin?: DiffOrigin;
  diffFiles?: string[];
  diffChars?: number;
  /** The judge. Recorded because a verdict is only as good as who gave it. */
  modelId: string;
  judgedAt: string;
  /**
   * The verify verdict that caused the gate to be skipped. Set ONLY alongside
   * `source: "verdict-not-pass"`; absent on every path where the gate actually
   * ran.
   *
   * Its own field rather than prose because FAIL and ERROR call for different
   * reading: FAIL means the change was judged and found wanting, ERROR means no
   * judgement was reached at all (a watchdog, a floor that could not run). A
   * reader auditing why the goal gate is dark needs to separate those, and run
   * `mtw9mpjt1ce3` is precisely the case where they diverge — its sprint 2 was
   * green and was recorded ERROR by a timeout.
   */
  verifyVerdict?: VerifyVerdict;
}

/** `sprints/<n>-goal-gate.json` — beside `<n>-outcome.json` and `<n>-verify.md`. */
export function goalGateRecordPath(flowDir: string, runId: string, sprintN: number): string {
  return join(sprintsDir(flowDir, runId), `${sprintN}-goal-gate.json`);
}

/** Build the record from an outcome the gate returned. */
export function toGoalGateRecord(
  outcome: Pick<GoalGateOutcome, "fired" | "detail" | "contradictions" | "diffOrigin" | "diffFiles" | "diffChars"> & {
    source: GoalGateRecordSource;
  },
  meta: { runId: string; sprintN: number; modelId: string; verifyVerdict?: VerifyVerdict },
): GoalGateRecord {
  return {
    sprintN: meta.sprintN,
    runId: meta.runId,
    fired: outcome.fired,
    source: outcome.source,
    detail: outcome.detail,
    contradictions: outcome.contradictions,
    diffOrigin: outcome.diffOrigin,
    diffFiles: outcome.diffFiles,
    diffChars: outcome.diffChars,
    modelId: meta.modelId,
    judgedAt: new Date().toISOString(),
    ...(meta.verifyVerdict === undefined ? {} : { verifyVerdict: meta.verifyVerdict }),
  };
}

/**
 * Persist the gate's decision beside the sprint artifacts the loop already writes.
 *
 * MEASURED, and the reason this exists: the gate ran on sprint 2 of a live run
 * and its verdict was afterwards unfindable — not in the CLI's database (every
 * text column of `messages`, `interaction_logs` and `tool_results` searched for
 * `goal-gate`), not in `debug.log`, and not under the run's own artifacts. That
 * it had run at all had to be inferred from control flow. `idealTrace` is a
 * no-op unless `MUONROI_IDEAL_TRACE` is set (`ideal-trace.ts:35`), the TUI
 * discards stderr with the alternate screen buffer, and the `aligned` path
 * yielded only a transcript chunk nothing persists.
 *
 * `diffFiles` and `diffChars` ride alongside the verdict deliberately: an
 * `aligned` sitting next to three bookkeeping files and 5,874 characters is a
 * wrong answer a reader can SEE, and finding that out the first time took a
 * live probe of a running repository.
 *
 * Never throws. A record that cannot be written is a lost audit trail; a record
 * that fails a sprint is a lost sprint. The failure is logged with its context
 * per the No Silent Catch rule and the caller carries on.
 */
export async function writeGoalGateRecord(flowDir: string, record: GoalGateRecord): Promise<boolean> {
  try {
    await mkdir(sprintsDir(flowDir, record.runId), { recursive: true });
    await atomicWriteJSON(goalGateRecordPath(flowDir, record.runId, record.sprintN), record);
    return true;
  } catch (err) {
    logger.error("orchestrator", "[goal-gate] could not persist the gate's verdict — the decision is not auditable", {
      flowDir,
      runId: record.runId,
      sprintN: record.sprintN,
      source: record.source,
      fired: record.fired,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
    });
    return false;
  }
}
