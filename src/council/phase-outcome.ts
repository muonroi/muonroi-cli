/** Build council outcome envelopes and resolve their next transition. */

import type { IntentKind } from "./intent-policy.js";
import type { ActionPlan } from "./types.js";

export interface EnhancedCouncilOutcome {
  /** Authoritative intent kind — bounded by {@link IntentKind}. Source: debatePlan.outputShape.kind. */
  type: IntentKind;
  summary: string;
  /** Dynamic sections — keys mirror {@link OutputShape.sections}. */
  sections?: Record<string, unknown>;
  // Back-compat fields. Synthesizer fills whichever match the shape.
  agreed?: string[];
  tradeoffs?: string[];
  recommendation?: string;
  actionItems?: string[];
  planUpdate?: string;
  resolvedQuestion?: { question: string; answer: string };
  plan?: ActionPlan;
  /**
   * Model-first post-debate options. The leader synthesis picks 2-4 actions
   * from the wired handler vocabulary that FIT this debate's intent (a bug
   * investigation vs an evaluation vs a plan warrant different follow-ups),
   * ordered best-first. Rendered as the post-debate askcard instead of the
   * old fixed "accept / research / apply" template. Empty/absent → index.ts
   * falls back to the deterministic option set.
   */
  nextActions?: Array<{ action: PostDebateActionId; label: string; reason?: string }>;
}

export type CouncilTrustLevel = "high" | "degraded" | "invalidated";
export type CouncilFailureClass = "none" | "synthesis_failed" | "partial_panel" | "criteria_unmet" | "ungrounded";
export type CouncilDegradationKind = "partial_panel" | "accepted_open_criteria" | "evidence_gap";
export type CouncilTransitionAction = "continue" | "degrade" | "hard_stop";

export interface PhaseOutcomeEnvelope {
  outcome: EnhancedCouncilOutcome | null;
  trustLevel: CouncilTrustLevel;
  failureClass: CouncilFailureClass;
  degradationKinds: CouncilDegradationKind[];
  canContinueNominally: boolean;
  decisionBasis: "debate" | "fallback" | "none";
  visibilityMessage?: string;
}

export function buildPhaseOutcomeEnvelope(input: {
  outcome: EnhancedCouncilOutcome | null;
  synthesisFailReason?: string;
  participantCount: number;
  activeCount: number;
  evidenceDensity?: number;
  taggedClaims?: number;
  unmetCriteriaCount?: number;
  acceptedEscalation?: boolean;
}): PhaseOutcomeEnvelope {
  if (!input.outcome) {
    return {
      outcome: input.outcome,
      trustLevel: "invalidated",
      failureClass: "synthesis_failed",
      degradationKinds: [],
      canContinueNominally: false,
      decisionBasis: "none",
      visibilityMessage: input.synthesisFailReason
        ? `Council could not produce a validated structured outcome: ${input.synthesisFailReason}`
        : "Council could not produce a validated structured outcome.",
    };
  }

  const degradationKinds: CouncilDegradationKind[] = [];
  let failureClass: CouncilFailureClass = "none";

  if (input.activeCount < input.participantCount) {
    degradationKinds.push("partial_panel");
    failureClass = "partial_panel";
  }
  if ((input.unmetCriteriaCount ?? 0) > 0 && input.acceptedEscalation) {
    degradationKinds.push("accepted_open_criteria");
    failureClass = failureClass === "none" ? "criteria_unmet" : failureClass;
  }
  if ((input.taggedClaims ?? 0) > 0 && (input.evidenceDensity ?? 0) <= 0) {
    degradationKinds.push("evidence_gap");
    failureClass = failureClass === "none" ? "ungrounded" : failureClass;
  }

  const trustLevel: CouncilTrustLevel = degradationKinds.length > 0 ? "degraded" : "high";
  const notes: string[] = [];
  if (degradationKinds.includes("partial_panel")) {
    notes.push("one or more panelists failed, so the decision was synthesized from a partial panel");
  }
  if (degradationKinds.includes("accepted_open_criteria")) {
    notes.push("the debate ended with accepted open success criteria");
  }
  if (degradationKinds.includes("evidence_gap")) {
    notes.push("grounding stayed weak: tagged claims were not backed by confirmed evidence");
  }

  return {
    outcome: input.outcome,
    trustLevel,
    failureClass,
    degradationKinds,
    canContinueNominally: trustLevel === "high",
    decisionBasis: degradationKinds.length > 0 ? "fallback" : "debate",
    visibilityMessage: notes.length > 0 ? `Decision quality degraded: ${notes.join("; ")}.` : undefined,
  };
}

export function resolvePhaseOutcomeTransition(
  envelope: PhaseOutcomeEnvelope,
  requestedAction: PostDebateActionId | "retry_synthesis" | "refine" | "" | undefined,
): CouncilTransitionAction {
  if (envelope.trustLevel === "invalidated") return "hard_stop";
  // `!requestedAction` already covers both "" and undefined — an explicit
  // `=== ""` after it is a dead branch (TS2367).
  if (!requestedAction || requestedAction === "save_exit" || requestedAction === "ask_followup") {
    return "continue";
  }
  if (requestedAction === "retry_synthesis" || requestedAction === "refine") {
    return envelope.trustLevel === "high" ? "continue" : "degrade";
  }
  return envelope.canContinueNominally ? "continue" : "degrade";
}

/**
 * Post-debate actions the leader may recommend. Bounded to handlers wired in
 * index.ts's post-debate switch — the model selects/orders/labels FROM this
 * vocabulary, it cannot invent new actions. Context-only actions
 * (retry_synthesis on failure, refine on empty sections) are added by index.ts,
 * not the model.
 */
export type PostDebateActionId =
  | "ask_followup"
  | "implement"
  | "save_exit"
  /**
   * Persist the outcome and hand control back to the session with the synthesis
   * enriched into the message history (appendCompletedTurn), so the agent keeps
   * working on the ORIGINAL task using the debate's trusted conclusion as
   * context. The right default for a pure discussion / hard-problem debate whose
   * deliverable is the conclusion itself. Behaves like save_exit at the handler
   * level (falls through to persistence) — the distinction is intent + framing.
   */
  | "continue_session";
