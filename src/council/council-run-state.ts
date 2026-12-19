/**
 * runCouncil's shared run state.
 *
 * ONE job: own the values more than one council step writes, so each step module
 * (council-step-*.ts, council-post-debate-*.ts, council-plan-handoff.ts) reads and
 * writes them through one object passed by reference instead of closing over
 * `runCouncil` locals. Values written once are returned by the step that writes
 * them; read-only inputs stay in the run environment.
 */
import type { FlowPhase } from "../workflow/types.js";
import type { ActionPlan, CouncilPanelTierDecision, EnhancedCouncilOutcome } from "./types.js";

/** I5 — the FLOW workflow state as it stood BEFORE this council touched it (see `flowStateBefore`). */
export interface CouncilFlowStateSnapshot {
  phase: FlowPhase | null;
  planVerified: boolean;
  planVerifyPath: string;
  /** Raw prior content, or null when the file did not exist. */
  planVerifyDoc: string | null;
}

export interface CouncilRunState {
  /** S1d — the member tier decision (roster step), revised by the critic/author separation. */
  panelTierDecision: CouncilPanelTierDecision | undefined;
  /** F6 — a critic seat still runs on the plan author's model (debate plan or plan review). */
  criticIsAuthor: true | undefined;
  /** The synthesized outcome; every re-synthesis route (retry, follow-up, refine, sprint lock) replaces it. */
  outcome: EnhancedCouncilOutcome | null;
  plan: ActionPlan | null;
  synthesisText: string;
  // `let`, not `const`: sprintPlanningMode re-invokes `runPlanning` a SECOND
  // time (the plan-lock re-synthesis below) and reassigns `synthesisText` from
  // that call's result — this must track the reason for THAT run's failure,
  // not go stale on whichever ran first. See the "empty-synthesis" bailReason
  // set at this function's final `return`.
  synthesisFailReason: string | undefined;
  // Post-debate action the user picked (hoisted so the completed-status guard +
  // the caller's auto-continue can both read it). Undefined until the card is
  // answered.
  postDebateAction: string | undefined;
  // Set only when the user picks "execute_plan" on the post-plan card below —
  // Phase E (bottom of this function) gates the new per-phase runPlanExecution
  // loop on this, never on the old flat ActionPlan `plan` variable. null under
  // `suppressPostDebate` too: that path skips this whole interactive block by
  // design (the calling agent decides what happens next, not the CLI — see the
  // option's doc comment above), so it correctly never auto-executes.
  executePlanPath: string | null;
  /**
   * I5 — the FLOW workflow state as it stood BEFORE this council touched it.
   *
   * `runPlanReview` writes `Plan Verified: yes` + `advancePhase(cwd,"execute")`
   * + `PLAN-VERIFY.md verdict: pass` (plan-phase.ts:454-460). Those are
   * CWD-SCOPED files that `canExecute(cwd, depth)` reads for EVERY subsequent
   * turn in that repo (workflow-engine.ts:227-243), and they persist after the
   * run — so a debate launched merely to discuss would leave the heavy-depth
   * mutation gate open indefinitely, and `advancePhase("execute")` silently
   * overwrites the `Phase` of an in-flight `/ideal` run in the same cwd.
   *
   * Captured before the plan block writes, restored after Phase E finishes, so
   * the unlock is scoped to the run that earned it. null when the snapshot
   * itself failed — then nothing is restored (better than restoring a guess).
   *
   * `PLAN-VERIFY.md` is snapshotted as raw content because it — not STATE.md's
   * `Plan Verified` — is what `canExecute` checks FIRST
   * (workflow-engine.ts:229-237, via `readPlanVerifyVerdict`). Restoring only
   * the STATE.md field would leave the gate wide open. The REVIEW itself is not
   * lost by this: the full reviewer output stays in `PLAN-REVIEW.md`;
   * `PLAN-VERIFY.md` is purely the gate token.
   */
  flowStateBefore: CouncilFlowStateSnapshot | null;
}

/** Initial values are the old `let` initialisers; synthesis assigns the four synthesis fields first. */
export function createCouncilRunState(): CouncilRunState {
  return {
    panelTierDecision: undefined,
    criticIsAuthor: undefined,
    outcome: null,
    plan: null,
    synthesisText: "",
    synthesisFailReason: undefined,
    postDebateAction: undefined,
    executePlanPath: null,
    flowStateBefore: null,
  };
}
