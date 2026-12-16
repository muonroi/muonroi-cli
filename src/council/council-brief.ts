/**
 * R1 — the council's shared brief block.
 *
 * Every call one model makes within one council (member: opening, responses,
 * round summaries, follow-ups; leader: research-need, debate plan, round
 * evaluations, synthesis) BEGINS with this block, byte-identical, so a provider
 * prompt cache can reuse it from the second call on. Measured before R1
 * (task-F4F5-report.md): consecutive same-model calls shared 0-23 tokens,
 * because each builder opened with its own persona sentence and the brief sat
 * at a different offset in every call.
 *
 * Only the council's STABLE inputs go here — problem statement, constraints,
 * success criteria, scope and the parent (ongoing-task) context. Nothing per
 * call: no round number, partner, stance, phase name or timestamp. Inputs that
 * appear mid-council (research findings, verified evidence) and all phase
 * instructions follow the block, in each builder.
 *
 * Its own module (not prompts.ts) so the leader calls built outside prompts.ts
 * (panel-select.ts, debate.ts research-need) render the very same bytes, and so
 * tests that mock prompts.js do not have to mock it.
 */

import type { ClarifiedSpec } from "./types.js";

/**
 * Ongoing-task context block, threaded from `spec.parentContext`. Both the
 * explicit `/council` path and auto-council attach the session/task context onto
 * the spec (see council/index.ts), so EVERY debate stage stays anchored to the
 * parent task and the decisions already made, instead of drifting off the
 * isolated sub-task. Capped so a long session context cannot blow the per-turn
 * debate prompt budget. (Moved verbatim from prompts.ts by R1.)
 */
export function ongoingContextBlock(spec: ClarifiedSpec, cap = 4000): string {
  const ctx = spec.parentContext?.trim();
  if (!ctx) return "";
  const body = ctx.length > cap ? `${ctx.slice(0, cap)}\n…(earlier context truncated)` : ctx;
  return (
    `\n## Ongoing Task Context\n` +
    `You are mid-way through a larger task — this debate continues that work; it does not restart it. ` +
    `Treat every decision recorded below as settled input: build directly on it, and make your arguments advance the parent task from where it stands now. ` +
    `Do not reopen settled decisions, do not propose starting over, and do not wander onto any problem other than the one this step serves.\n` +
    `${body}\n\n---\n\n`
  );
}

/**
 * The first bytes of the shared block: the brief heading and the problem line.
 * Panel selection runs before the spec exists (council/index.ts resolves the
 * panel, then clarifies), so it can only start with this head; when the
 * problem statement is the topic (the skip-clarification path a plan review
 * takes) the leader's panel_select → research_need pair shares it.
 */
export function renderCouncilBriefHead(problemStatement: string): string {
  return `## Discussion Brief\nProblem: ${problemStatement}\n`;
}

/**
 * The shared block itself. A function of the spec alone. Always ends with a
 * `---` separator line so the phase instructions after it start cleanly.
 */
export function buildCouncilSharedBlock(spec: ClarifiedSpec): string {
  const ongoing = ongoingContextBlock(spec);
  return (
    renderCouncilBriefHead(spec.problemStatement) +
    // `?? []` / `?? ""`: before R1 only the opening rendered constraints and
    // scope, and partial specs (tests, older checkpoints) reach the other builders.
    `Constraints: ${(spec.constraints ?? []).join("; ")}\n` +
    `Success Criteria: ${(spec.successCriteria ?? []).join("; ")}\n` +
    `Scope: ${spec.scope ?? ""}\n` +
    (ongoing || "\n---\n\n")
  );
}
