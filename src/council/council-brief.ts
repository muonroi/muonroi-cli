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

import { randomUUID } from "node:crypto";
import type { ClarifiedSpec } from "./types.js";

/** Parent context is capped at this many chars inside the block. */
const PARENT_CONTEXT_CAP = 4000;

/**
 * The part of `spec.parentContext` the block carries: the trimmed text, cut at
 * the cap. "" when there is none.
 */
export function carriedParentContext(spec: ClarifiedSpec, cap = PARENT_CONTEXT_CAP): string {
  const ctx = spec.parentContext?.trim();
  return ctx ? ctx.slice(0, cap) : "";
}

/**
 * Ongoing-task context DATA, threaded from `spec.parentContext`. Both the
 * explicit `/council` path and auto-council attach the session/task context onto
 * the spec (see council/index.ts), so EVERY debate stage stays anchored to the
 * parent task and the decisions already made, instead of drifting off the
 * isolated sub-task. Capped so a long session context cannot blow the per-turn
 * debate prompt budget.
 *
 * R1 fix round 1 (M3): data only. The instruction paragraph that used to sit
 * under this heading is {@link ongoingContextInstruction}, sent only by the
 * calls that had it before R1, in their own (second) system message.
 */
function ongoingContextData(spec: ClarifiedSpec): string {
  const ctx = spec.parentContext?.trim();
  if (!ctx) return "";
  const body = ctx.length > PARENT_CONTEXT_CAP ? `${carriedParentContext(spec)}\n…(earlier context truncated)` : ctx;
  return `\n## Ongoing Task Context\n${body}\n\n---\n\n`;
}

/**
 * The ongoing-context instruction, moved out of the data block. One word
 * changed: "recorded below" → "recorded above", because the context it points
 * at now sits in the shared block, before this message. "" without a parent
 * context (as before R1).
 */
export function ongoingContextInstruction(spec: ClarifiedSpec): string {
  if (!spec.parentContext?.trim()) return "";
  return (
    `You are mid-way through a larger task — this debate continues that work; it does not restart it. ` +
    `Treat every decision recorded above as settled input: build directly on it, and make your arguments advance the parent task from where it stands now. ` +
    `Do not reopen settled decisions, do not propose starting over, and do not wander onto any problem other than the one this step serves.\n\n`
  );
}

/**
 * The first bytes of the shared block: the brief heading and the problem line.
 * Panel selection runs before the spec exists (council/index.ts resolves the
 * panel, then clarifies), so its first system message is only this head; when
 * the problem statement is the topic (the skip-clarification path a plan review
 * takes) it is a byte prefix of the research_need call's first message.
 */
export function renderCouncilBriefHead(problemStatement: string): string {
  return `## Discussion Brief\nProblem: ${problemStatement}\n`;
}

/**
 * R1 fix round 2 (G) — the shared block as TWO system messages: [head: the
 * brief heading + Problem line] and [rest: constraints, criteria, scope and the
 * ongoing context]. Panel selection runs before the spec exists and can only
 * send the head; as its own message it is identical to every later leader
 * call's first message (when the problem statement is the topic), so the
 * ~5.3K-token problem statement is reusable from the leader's second call on.
 * DATA ONLY, a function of the spec alone; the rest always ends with a `---`
 * separator line.
 */
export function buildCouncilSharedParts(spec: ClarifiedSpec): [head: string, rest: string] {
  const ongoing = ongoingContextData(spec);
  return [
    renderCouncilBriefHead(spec.problemStatement),
    // `?? []` / `?? ""`: before R1 only the opening rendered constraints and
    // scope, and partial specs (tests, older checkpoints) reach the other builders.
    `Constraints: ${(spec.constraints ?? []).join("; ")}\n` +
      `Success Criteria: ${(spec.successCriteria ?? []).join("; ")}\n` +
      `Scope: ${spec.scope ?? ""}\n` +
      (ongoing || "\n---\n\n"),
  ];
}

/** The shared block as one text (head + rest), e.g. for measuring. */
export function buildCouncilSharedBlock(spec: ClarifiedSpec): string {
  return buildCouncilSharedParts(spec).join("");
}

/**
 * R1 fix round 1 — boundary between a council call's system MESSAGES.
 *
 * Live evidence (ChatGPT Codex backend, cache-exp Experiments 3-4): a shared
 * prefix INSIDE one system message read 0 cached on the next call (4/4
 * replays); the same tokens as their own message read 4,864 cached. The AI SDK
 * sends each system message as its own `developer` input item. Builders return
 * `system` as one string with this marker between the shared block and the
 * per-call instructions, so every existing consumer (mocks, tests, retries,
 * ledgers) keeps a plain string; `collectStreamText` (llm.ts) splits it into
 * separate system messages right before the wire (or joins them back into one
 * string on a provider without the `separateSystemMessages` capability). An
 * HTML comment, so a transport that did not split would leak only an inert
 * comment.
 *
 * Fix round 2 (M): the marker carries a per-process random nonce. Data — a
 * problem statement, parent context or snapshot text that quotes a marker —
 * cannot contain this process's nonce, so it can never create a split. (The
 * committed snapshots normalize the nonce away before comparing.)
 */
export const COUNCIL_SYSTEM_BOUNDARY = `\n<!-- council:system-boundary:${randomUUID()} -->\n`;

/** One system string carrying one system message per part (shared parts first, instructions last). */
export function joinCouncilSystem(...parts: string[]): string {
  return parts.join(COUNCIL_SYSTEM_BOUNDARY);
}

/** The system messages a council system string carries (one part when unmarked). */
export function splitCouncilSystem(system: string): string[] {
  return system.split(COUNCIL_SYSTEM_BOUNDARY);
}

/**
 * R1 fix round 1 (M2) — `context` minus the parent context the shared block
 * already carries. The opening's conversation context and research_need's
 * Context line both start with the same text as `spec.parentContext`
 * (council/index.ts sets it to the trimmed conversation context), so repeating
 * it costs tokens on every such call. Only the CARRIED part (the first 4,000
 * chars) is stripped; a leading `---` separator left behind is dropped.
 * Returns "" when the block covers all of `context`, and `context` unchanged
 * when it does not start with the carried text (or there is no parent context).
 */
export function contextBeyondBrief(spec: ClarifiedSpec, context: string): string {
  const carried = carriedParentContext(spec);
  if (!carried) return context;
  const t = context.trim();
  if (carried.startsWith(t)) return "";
  if (!t.startsWith(carried)) return context;
  return t
    .slice(carried.length)
    .replace(/^(?:\s*-{3,}\s*)+/, "")
    .trim();
}
