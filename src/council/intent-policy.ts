/** Classify council intents and determine eligibility for post-debate actions. */

// ── Council Outcome (extends existing for backward compat) ───────────────────

/**
 * Bounded output-intent kind. The leader LLM selects FROM this vocabulary; an
 * out-of-set value is coerced to "evaluation" at the planner/consumer boundary
 * (see coerceIntentKind). This makes "drifted intent" unrepresentable at the
 * type level — three prior bugs (bab91d29, 5c18d1d5, 12d3022b) all branched on
 * a free-form string the model emitted and the code trusted.
 *
 * Two clusters:
 *   - ANALYSIS kinds — the synthesis IS the deliverable; never a build mandate:
 *     decision | evaluation | investigation | resolve_question
 *   - IMPLEMENTATION kinds — carry an "original task" forward through the build
 *     workflow: implementation_plan | action_items
 */
export type IntentKind =
  | "decision"
  | "evaluation"
  | "investigation"
  | "resolve_question"
  | "implementation_plan"
  | "action_items";

/** Analysis-shape kinds. Synthesis is self-contained — no build carry-forward. */
export const ANALYSIS_INTENT_KINDS = new Set<IntentKind>([
  "decision",
  "evaluation",
  "investigation",
  "resolve_question",
]);

/** Implementation-shape kinds. The post-debate flow may carry the conclusion forward. */
export const IMPLEMENTATION_INTENT_KINDS = new Set<IntentKind>(["implementation_plan", "action_items"]);

/**
 * Coerce any LLM-emitted value into a valid IntentKind. Unknown / empty / non-string
 * → "evaluation" (the safe analysis default — never a build mandate). Call this at
 * every boundary where untrusted model output becomes an IntentKind.
 */
export function coerceIntentKind(raw: unknown): IntentKind {
  if (typeof raw !== "string") return "evaluation";
  const trimmed = raw.trim();
  return ANALYSIS_INTENT_KINDS.has(trimmed as IntentKind) || IMPLEMENTATION_INTENT_KINDS.has(trimmed as IntentKind)
    ? (trimmed as IntentKind)
    : "evaluation";
}

/** True for implementation-shape kinds (the post-debate flow may carry forward). */
export function isImplementationKind(kind: IntentKind): boolean {
  return IMPLEMENTATION_INTENT_KINDS.has(kind);
}

/**
 * Amendment A1 (2026-08-07, session 947db934b573) — may `action` be the
 * post-debate DEFAULT selection under the locked `kind`?
 *
 * This is a DEFAULT-eligibility check only — never a filter. The ruling is
 * "not default", not "not offered": an action this returns false for must
 * stay visible in the option list (the model-first option policy exists so a
 * debate can surface build work the user did not know to ask for — see
 * session 8191ecaee149 — and suppressing the option would re-break that).
 *
 * Derived from the existing ANALYSIS/IMPLEMENTATION_INTENT_KINDS split via
 * isImplementationKind — no new hardcoded kind list. "implement" is the only
 * build action in PostDebateActionId, so it is the only action gated: for an
 * analysis-shape kind (the synthesis IS the deliverable, never a build
 * mandate) it is not default-eligible; for an implementation-shape kind, or
 * for every other action id (including the context-only "refine" /
 * "retry_synthesis" values index.ts adds), it is.
 */
export function isDefaultEligiblePostDebateAction(kind: IntentKind, action: string): boolean {
  if (action !== "implement") return true;
  return isImplementationKind(kind);
}
