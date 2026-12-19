/**
 * src/storage/ui-interaction-log.ts
 *
 * Typed, fail-open helpers for persisting UI lifecycle events (askcard
 * open/answered/cancel, sprint stage transitions, sprint halt, route
 * decisions) into `interaction_logs` with event_type='ui_interaction'.
 *
 * The matching LiveEvent payloads are emitted to the harness sidechannel
 * for E2E tests — these helpers persist the *same* events so that
 * `/export` can render an Interaction Timeline section reconstructing
 * what the user did (which option, which key, at what step).
 *
 * All calls are fire-and-forget — DB errors must never break the UI flow.
 */

import { logInteraction } from "./interaction-log.js";

export type UIInteractionSubtype =
  | "route_decision"
  | "sprint_stage"
  | "sprint_halt"
  | "askcard_open"
  | "askcard_answered"
  | "askcard_cancel"
  | "askcard_withdrawn"
  | "askcard_answered_stale"
  | "halt_card_open"
  | "halt_card_answered"
  | "init_new_step"
  | "init_new_submitted"
  | "init_new_result"
  | "init_new_resume"
  | "init_new_retry"
  | "point_to_existing_resume";

interface RouteDecisionPayload {
  path: "hot-path" | "council" | "maintain";
  complexity: string;
  forceCouncil: boolean;
  /** PIL sufficiency gaps that forced the Council path (empty when complete). */
  sufficiencyMissing?: readonly string[];
  runId: string;
}

interface SprintStagePayload {
  sprintIndex: number;
  stage: "planning" | "implementation" | "verification" | "judgment";
  runId: string;
}

interface SprintHaltPayload {
  sprintN: number;
  reason: string;
  runId: string;
}

interface AskcardOpenPayload {
  questionId: string;
  question: string;
  phase: string;
  optionCount: number;
  defaultIndex?: number;
  /**
   * The rendered option labels, in order. Persisted so a DB / `usage forensics`
   * audit can measure WHAT the "Recommended" badge pointed at — not just its
   * index. Without it, recommend-correctness (e.g. the scope-card "Entire
   * project" fix) was unverifiable from past sessions: metadata only carried
   * optionCount + defaultIndex, never the labels.
   */
  optionLabels?: string[];
  /** Convenience: optionLabels[defaultIndex] — the recommended option's label. */
  recommendedLabel?: string;
}

interface AskcardAnsweredPayload {
  questionId: string;
  answerKind: string;
  answerText: string;
  /**
   * The label of the chosen option as rendered to the user. Lets `usage
   * forensics` and the export timeline answer "what was actually selected"
   * without cross-referencing the matching askcard_open row — e.g. when
   * answerText is "accept" the label still carries the underlying
   * recommendation value ("Recommended: 'saas' — …").
   */
  selectedOptionLabel?: string;
}

interface AskcardCancelPayload {
  questionId: string;
}

/** The backend stopped waiting for a council question; the card was withdrawn. */
interface AskcardWithdrawnPayload {
  questionId: string;
  reason: string;
  notice: string;
}

/** An answer (or dismissal) reached the backend after its question was withdrawn: not applied. */
interface AskcardAnsweredStalePayload {
  questionId: string;
  answerKind: string;
  answerText: string;
  reason?: string;
}

interface HaltCardOpenPayload {
  reason: string;
  optionCount: number;
  optionIds: string[];
  /**
   * Present only for a "sprint_failed" halt raised from a caught exception in
   * use-app-logic.tsx (`trigger: "loop_throw"`). Before this existed the error
   * text shown on screen was dropped before it reached this row, leaving no
   * error text at all for a post-mortem to read (see
   * `../ui/sprint-failed-halt.ts`). Truncated — never dump an unbounded
   * message/stack into one row.
   */
  trigger?: string;
  sprintN?: number | null;
  errorMessage?: string;
  errorStack?: string;
  /** Id of the option the card pre-selects (deriveHaltRecommendation); null when none is safe. */
  recommended?: string | null;
}

/**
 * halt_card_open for a `/ideal` run that broke with a thrown error: the
 * `buildSprintFailedHaltData` shape (src/ui/sprint-failed-halt.ts), which carries
 * the error text but no option list.
 */
interface HaltCardThrowPayload {
  reason: string;
  trigger: string;
  sprintN: number | null;
  errorMessage: string;
  errorStack?: string;
}

interface HaltCardAnsweredPayload {
  chosenId: string;
  chosenLabel: string;
  index: number;
}

interface InitNewStepPayload {
  from: string;
  to: string;
}

interface InitNewSubmittedPayload {
  projectName: string;
  feStack: string;
  bbTemplate: string | null;
  packageCount: number;
}

interface InitNewResultPayload {
  outcome: "done" | "error";
  message: string;
  usedDotnetTemplate?: boolean;
  /**
   * Plan 23-fix — true when this result came from a manual retry in the
   * error state (no re-running of council debate). Lets forensics see
   * how often the retry path fires vs first-attempt success.
   */
  viaRetry?: boolean;
}

interface InitNewResumePayload {
  projectDir: string;
  templateName: string;
  originalPrompt: string;
  /** Plan 23-fix — set when resume followed a retry rather than first scaffold. */
  viaRetry?: boolean;
}

/** /ideal resumed in an existing project the user pointed to. */
interface PointToExistingResumePayload {
  projectDir: string;
  originalPrompt: string;
}

interface InitNewRetryPayload {
  projectName: string;
  feStack: string;
  bbTemplate: string | null;
}

/** Auto-resolved loop-cap event (no user prompt). Replaces the old askcard_open for tool-loop-cap. */
interface LoopCapAutoPayload {
  questionId: string;
  phase: "tool-loop-cap";
  autoVerdict: "continue" | "stop";
  kind: "pattern" | "cap";
  stepNumber: number;
  /** Only present for pattern kind. */
  toolName?: string;
  count?: number;
  naturalCeiling?: number | null;
  /** Only present for cap kind. */
  cap?: number;
}
type Payload =
  | { subtype: "route_decision"; data: RouteDecisionPayload }
  | { subtype: "sprint_stage"; data: SprintStagePayload }
  | { subtype: "sprint_halt"; data: SprintHaltPayload }
  | { subtype: "askcard_open"; data: AskcardOpenPayload }
  | { subtype: "askcard_answered"; data: AskcardAnsweredPayload }
  | { subtype: "askcard_cancel"; data: AskcardCancelPayload }
  | { subtype: "askcard_withdrawn"; data: AskcardWithdrawnPayload }
  | { subtype: "askcard_answered_stale"; data: AskcardAnsweredStalePayload }
  | { subtype: "halt_card_open"; data: HaltCardOpenPayload | HaltCardThrowPayload }
  | { subtype: "halt_card_answered"; data: HaltCardAnsweredPayload }
  | { subtype: "init_new_step"; data: InitNewStepPayload }
  | { subtype: "init_new_submitted"; data: InitNewSubmittedPayload }
  | { subtype: "init_new_result"; data: InitNewResultPayload }
  | { subtype: "init_new_resume"; data: InitNewResumePayload }
  | { subtype: "init_new_retry"; data: InitNewRetryPayload }
  | { subtype: "point_to_existing_resume"; data: PointToExistingResumePayload }
  | { subtype: "loop_cap_auto"; data: LoopCapAutoPayload };

/**
 * Persist a UI lifecycle event. Caller passes a discriminated payload so
 * downstream consumers (export renderer, future analytics) can rely on a
 * fixed shape per subtype without parsing free-form JSON.
 */
export function logUIInteraction(sessionId: string | undefined | null, payload: Payload): void {
  if (!sessionId) return;
  try {
    logInteraction(sessionId, "ui_interaction", {
      eventSubtype: payload.subtype,
      data: payload.data as unknown as Record<string, unknown>,
    });
  } catch (err) {
    // Fail-open (logInteraction is itself guarded; this is defensive). Surface
    // the subtype so a serialization fault here is at least diagnosable.
    console.error(`[ui-interaction-log] persist failed for subtype=${payload.subtype}: ${(err as Error)?.message}`);
  }
}
