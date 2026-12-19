import type { ModelMessage } from "ai";
import type { StreamChunk } from "../types/index.js";
import { EDIT_SPEC_OPTION_VALUE } from "./launch-card.js";
import type {
  ClarifiedSpec,
  CouncilLLM,
  CouncilStats,
  IntentKind,
  IsolatedTaskRunner,
  ItemDebateFocus,
  QuestionResponder,
} from "./types.js";

/**
 * Wrap a CouncilLLM so every model call inherits the council-wide abort
 * signal. The whole generate-based call path (clarifier, research-need eval,
 * leader round-eval, opening statements, round summary, spec/plan synthesis,
 * and the debate-planner retry) calls `llm.generate(...)` with NO signal arg —
 * none of those sites thread one. Injecting it here in ONE place makes them all
 * cancellable without touching each signature.
 *
 * `debate`/`research` are wrapped for the SAME reason, for a different caller.
 * Inside `runCouncil` they already receive `config.signal` explicitly, so the
 * `sig ?? signal` precedence below makes the wrap a no-op there. But `/ideal`
 * reaches `runDebate` through `loop-driver.ts:761` with a config that carries
 * NO `signal` field at all (and `debate.ts:692` reads `config.signal`), and it
 * reaches the sprint-planning `runCouncil` (`sprint-runner.ts:821`) with no
 * `options.signal` either — so on the product-loop path every debate/research
 * call was uncancellable for exactly the same reason generate was. Wrapping all
 * three here is what lets `Agent.abort()` reach a pending `/ideal` council
 * without threading a signal through ten product-loop modules.
 *
 * An explicit per-call signal wins over the injected one. Returns the original
 * llm untouched when no signal is configured.
 */
export function withCouncilSignal(llm: CouncilLLM, signal: AbortSignal | undefined): CouncilLLM {
  if (!signal) return llm;
  return {
    ...llm,
    // onDiagnostics MUST be forwarded: it is the 7th parameter and the ONLY
    // channel carrying per-call forensics (requestIssued / streamedChars /
    // elapsed) up to the candidate-failure record. Dropping it here would make
    // the G2 fields silently undefined on exactly the wrapped path — the
    // product loop, i.e. `/ideal`, i.e. the run that crashed.
    generate: (modelId, system, prompt, maxTokens, onUsage, sig, onDiagnostics) =>
      llm.generate(modelId, system, prompt, maxTokens, onUsage, sig ?? signal, onDiagnostics),
    debate: (modelId, system, prompt, sig, persistTrace, options, onUsage) =>
      llm.debate(modelId, system, prompt, sig ?? signal, persistTrace, options, onUsage),
    research: (modelId, topic, conversationContext, sig, persistTrace, options, onUsage) =>
      llm.research(modelId, topic, conversationContext, sig ?? signal, persistTrace, options, onUsage),
  };
}

/**
 * Explicit `/council …` is the ONLY caller that runs the clarifier — auto-council
 * (message-processor) and the sprint-planner both pass `skipClarification: true`.
 * Capping it to a single round (down from the ready-gate's MAX_CLARIFY_ROUNDS=12)
 * stops the 2-3 rounds of follow-up askcards users hit on already-detailed topics
 * (see project-council-subsystem memory). The per-round ready-gate has no
 * production behavioural effect anyway — `spec.ready`/`confidenceScore`/
 * `remainingGaps` are write-only — so its only real cost is the extra rounds.
 * Round 0 still runs, so the user is asked the key questions exactly once.
 */
export const EXPLICIT_COUNCIL_CLARIFY_ROUNDS = 1;

/**
 * Amendment A2 — hard cap on how many times the S1 launch card can be edited
 * (topic/outcome) before it starts. Bounds a pathological loop (a user, or a
 * misbehaving headless caller, repeatedly picking "Edit"): once the cap is
 * reached the card stops offering the edit option (`allowEdit: false`,
 * launch-card.ts), forcing the run toward start/cheap/refine/cancel.
 */
export const MAX_LAUNCH_CARD_EDIT_ROUNDS = 3;

/**
 * Amendment A2 — the ONE condition for "will a human see the S1 launch
 * card?". Shared by the auto-council spec-inference call (pay for
 * `inferSpecFromTopicOnly` only when its result will actually be rendered)
 * and the S1 block itself. A drift between the two would either burn a
 * leader call nobody sees, or render the card without ever having paid for
 * the real spec — the brief calls this out explicitly as load-bearing.
 *
 * Written as a type predicate (`sessionId is string`), not a closure, so
 * `if (willShowLaunchCard(sessionId, ...))` narrows the CALLER's `sessionId`
 * to `string` for the rest of that block — TypeScript only narrows a checked
 * identifier through a user-defined type guard, not through an opaque
 * boolean-returning closure, and both call sites need that narrowing to pass
 * `sessionId` on to functions that require `string`.
 */
export function willShowLaunchCard(
  sessionId: string | undefined,
  suppressPreDebateCards: boolean | undefined,
  sprintPlanningMode: boolean | undefined,
  aborted: boolean,
): sessionId is string {
  return Boolean(sessionId) && !suppressPreDebateCards && !sprintPlanningMode && !aborted;
}

/**
 * Amendment A2 — the S1 edit loop's cap-exit edge case. The loop's break
 * condition is `choice !== EDIT_SPEC_OPTION_VALUE || editRounds >=
 * MAX_LAUNCH_CARD_EDIT_ROUNDS`, so it CAN exit with `choice` still equal to
 * the sentinel — that happens only if a caller returns a value the rendered
 * card never actually offered (once the cap is hit the card renders with
 * `allowEdit: false`, which drops the option from `options` entirely — see
 * `launch-card.ts`). `parseIntentAnswer` would incidentally absorb that case
 * today (an unrecognised value falls back to the caller's proposed kind), but
 * relying on that is fragile: a future change to `parseIntentAnswer`'s
 * fallback rule could silently reopen this path to being read as a genuine
 * run-shape/intent value. Clamp explicitly instead, as its own pure function
 * so the clamp is unit-testable independent of whatever `parseIntentAnswer`
 * does today.
 */
export function resolveCappedChoice(choice: string): string {
  return choice === EDIT_SPEC_OPTION_VALUE ? "start" : choice;
}

export interface RunCouncilOptions {
  /** Host-only participant trace; also emitted for detached councils. */
  onCouncilRecord?: (record: import("./types.js").CouncilMemoryRecord) => void | Promise<void>;
  /** Final leader contract survives spec inference and debate shape selection. */
  synthesisOutputContract?: string;
  /**
   * F6 — the model that authored the plan under review (plan-review councils only;
   * the dispatching main's model). The critic/adversarial stance is kept off it
   * when any other eligible model exists; otherwise the record carries
   * `criticIsAuthor: true`.
   */
  planAuthorModelId?: string;
  /**
   * R35 — the caller's explicit output language for a contract council (one with
   * `synthesisOutputContract`), e.g. the parent session's user language. Used
   * only when the councilLanguage setting is unset/"auto"; English otherwise.
   * See contract-language.ts.
   */
  outputLanguage?: string;
  /**
   * R35 / fix round 2 (N1) — "fixed" marks a WORKFLOW / machine-built contract
   * council (plan review, verify council): its output language is fixed (see
   * contract-language.ts). Absent → the councilLanguage setting as before R35,
   * even with a contract: user /council and convene_council go through
   * startCouncil, which always sets a default contract, and must stay "auto".
   * Passing `outputLanguage` also fixes it.
   */
  languagePolicy?: "fixed";
  skipClarification?: boolean;
  userModelMessage?: ModelMessage;
  signal?: AbortSignal;
  /**
   * Hard cap on clarification rounds for the explicit /council path. Defaults to
   * EXPLICIT_COUNCIL_CLARIFY_ROUNDS (1). Callers that genuinely want the full
   * multi-round ready-gate can raise it; auto-council/sprint pass
   * skipClarification:true and never reach the clarifier regardless.
   */
  clarifyMaxRounds?: number;
  /** Working directory used to resolve the "current project" snapshot. */
  cwd?: string;
  /** Shared stats object from orchestrator — when provided, runCouncil uses it instead of a local one so stats.calls is accurate (Phase 14 CQ-01). */
  councilStats?: CouncilStats;
  /**
   * C2: Run directory for writing decisions.lock.md after synthesis.
   * Typically <flowDir>/runs/<runId>. When absent the lock file is skipped.
   */
  runDir?: string;
  /**
   * Fired with the post-debate action the user chose (e.g. "continue_session",
   * "save_exit"). Lets the caller (runCouncilV2) auto-continue an agent turn on
   * "continue_session" instead of ending at the composer. Called at most once.
   */
  onPostDebateAction?: (action: string) => void;
  /**
   * Fired once the user locks `spec.intentKind` on the launch card (task-2 —
   * the "before any spend" gate). Lets the caller (runCouncilV2 / the
   * auto-council path in tool-engine) relay the lock across the same seam
   * `onPostDebateAction` uses, so `postDebateContinuation` outside this module
   * can resolve the run's kind through `resolveRunKind` instead of falling
   * back to the post-hoc synthesis regex. Never fired under
   * `suppressPreDebateCards` / `sprintPlanningMode` (the card doesn't run
   * there) — callers correctly see no lock and fall back.
   */
  onIntentLocked?: (kind: IntentKind) => void;
  /**
   * When true, the leader-auto-promote note and the `Leader: … · Panel: …`
   * summary are NOT emitted as inline `content` chunks — the same data still
   * rides the structured `council_meta` patch, which the TUI Context Rail
   * renders as ambient sidebar rows. Set by the TUI when the rail is active
   * (`isContextRailEnabled()`) so the roster is not duplicated (rail + inline)
   * and does not read as a decision announced before any task assessment.
   * Railless sinks (headless, telegram) leave it unset → inline is preserved.
   */
  suppressInlineMeta?: boolean;
  /**
   * When true, the preflight "approve discussion plan" card is auto-approved
   * (no user gate). Set by the sprint-planning call site (`runSprint`): the
   * overall product plan + spec were already approved at the `/ideal` preflight,
   * so re-gating each sprint's internal plan is a redundant rubber-stamp that
   * strands the loop BEFORE implementation is ever reached. The meaningful gate
   * — the post-sprint customer verdict — still fires, so the user reviews each
   * sprint's OUTPUT, not its plan.
   */
  autoApprovePreflight?: boolean;
  /**
   * When true, skip the (redundant) research phase inside the debate. Set by the
   * sprint-planning call site: CB-1 already researched the product at the
   * product level; the per-sprint plan reuses that grounding (the ProductSpec is
   * embedded in the council topic) instead of paying for a second research pass.
   */
  skipResearch?: boolean;
  /**
   * When true, this council runs INSIDE an automated per-sprint planning pass
   * (`runSprint`) — there is no interactive user turn and no real `sessions` row
   * (the caller passes the product-RUN id as sessionId). Two consequences:
   *
   *  1. The post-debate continuation menu is SUPPRESSED. Presenting "Refine /
   *     Save & Exit / Lock plan" here strands the sprint before implementation —
   *     the observed blocker: picking "Save & Exit" ended the run with NO Sprint
   *     Implementation, and "Refine" (the default) looped back into more debate.
   *     Instead the synthesized plan is auto-locked (equivalent to "Lock plan and
   *     execute Sprint 1") and control returns to the sprint runner.
   *  2. Session-scoped persistence (appendSystemMessage / logInteraction /
   *     SessionStore.setStatus) is SKIPPED. Those tables FK-reference
   *     `sessions(id)`; the product-run id has no session row, so the FIRST write
   *     throws `FOREIGN KEY constraint failed` — which previously aborted the
   *     entire persist block (silently, under a bare catch), taking
   *     `writeDecisionsLock` down with it. Skipping them lets the file-based
   *     decisions.lock artifact actually get written for sprint-runner injection.
   */
  sprintPlanningMode?: boolean;
  /**
   * PRE-debate suppression: **no human is present to answer a blocking card
   * before the debate concludes.** Three consumers, all of which would hang an
   * autonomous mid-agent-turn council:
   *   1. the S1 launch card (intent + spend shape),
   *   2. the preflight discussion-plan approval (auto-approved instead),
   *   3. the mid-debate B4 escalation card (auto-accepted instead).
   *
   * Set by the agent-convened callers only — `convene_council`
   * (tool-engine ~:3691) and the `runDebate` builtin (~:1077). The `/council`
   * slash path and the auto-council path both leave it false: a human is at the
   * composer in both cases.
   *
   * Replaces `convenePath` (2026-08-06, C2). `convenePath` named the caller, not
   * the condition, and had accreted a FOURTH meaning — it also skipped the whole
   * post-debate block, which since 2026-08-04 contains the only two consumers of
   * the launch card's intent lock (`resolveRunKind` and the planner/review/
   * post-plan-card block). `/council` set `convenePath: true` + `allowLaunchCard`,
   * so it showed the user "Implement — plan it, review it, then build", locked
   * the kind, paid for the debate, and then skipped every consumer of that lock:
   * no planner, no PLAN.md, no review, no card, no phase loop. Splitting the flag
   * is what makes the intent gate real on that path.
   */
  suppressPreDebateCards?: boolean;
  /**
   * POST-debate suppression: **the CLI must not hardcode what happens after the
   * debate.** When true, render clarify(optional)+debate+synthesis exactly as
   * normal, then RETURN the synthesis string WITHOUT any post-debate decision
   * surface: NO `pickPostDebateRecommendation`, NO option set, NO
   * `council_question` post-debate card, NO planner/plan-review/post-plan card,
   * NO `onPostDebateAction`, NO `postDebateContinuation` routing. The calling
   * AGENT decides what happens next (continue silently, ask the user via
   * `ask_user`, or hand off to `/ideal`) — user directive: no CLI-hardcoded
   * post-council branch. The persistence block (decisions.lock, judge, council
   * record) still runs — it is an audit trail, not a decision.
   *
   * Independent of `suppressPreDebateCards`: today both are set together (only
   * the agent-convened callers set either), but they answer different questions
   * — "is anyone there to answer?" vs "whose decision is the next step?" — and
   * conflating them is what produced the cosmetic intent gate documented above.
   */
  suppressPostDebate?: boolean;
  /**
   * #2 — isolated sub-agent bridge (orchestrator.runTaskRequest). When wired,
   * the debate's research phase runs in a budget-capped explore sub-agent
   * instead of an in-process 15-step generateText. Forwarded onto CouncilConfig
   * for runDebate. Optional — omitted by headless/direct callers/tests.
   */
  runIsolatedTask?: IsolatedTaskRunner;
  /**
   * Gate A — caller-threaded out-of-repo ("external") scope. Set by the auto-
   * council path (tool-engine.ts) from the main turn's already-classified
   * `pilCtx.scopeKind`, so a topic already known to be external doesn't need
   * a second self-classification round-trip inside `runCouncil`. When set it
   * OVERRIDES this call's own self-classification (see `externalTopic`
   * derivation below); undefined falls through to self-classify.
   */
  externalTopic?: boolean;
  /** Model tool entry already owns its context; never wait for server PIL again. */
  skipPil?: boolean;
  /**
   * C5 — per-item debate scoping, forwarded verbatim onto
   * `CouncilConfig.perRoundFocus` (see `debate.ts`): when set and non-empty,
   * round N argues `perRoundFocus[N-1]` instead of the whole plan every
   * round. Set by `product-loop/item-debate-runner.ts` (C5); absent for
   * every other caller (sprint planning, `/council`, agent-convened runs),
   * which keeps their debates byte-identical to before this field existed.
   */
  perRoundFocus?: readonly ItemDebateFocus[];
}

/**
 * Amendment A2 — the S1 "Edit topic or outcome" round. Collects the
 * correction as TWO dedicated freetext questions (topic, then outcome) rather
 * than folding a freetext option into the launch card's own answer.
 *
 * This is deliberate, not incidental — see "Trap 2" in the A2 design doc.
 * `QuestionResponder` (`(questionId) => Promise<string>`) returns ONLY the
 * final text; the `CouncilQuestionOption.kind` the user picked ("choice" vs
 * "freetext") never reaches this module (council-manager.ts's
 * `respondToQuestion` drops it — see `CouncilQuestionAnswer.kind` in
 * council-question-card.tsx). So if the S1 card itself carried a freetext
 * option, a user typing e.g. "evaluation" as their corrected topic would
 * return the string "evaluation" — indistinguishable, at this call site, from
 * a `kind:"choice"` pick whose `value` happens to be the IntentKind
 * "evaluation". `parseIntentAnswer`/`coerceIntentKind` would silently accept
 * it as an intent pick and the edit would vanish with no error.
 *
 * The fix is structural, not a string check: the S1 card offers only a
 * `kind:"choice"` option (`EDIT_SPEC_OPTION_VALUE`, a sentinel outside the
 * `IntentKind` union and outside {"start","cheap","refine","cancel"}).
 * Picking it is recognised by exact equality BEFORE `parseIntentAnswer` is
 * ever called (see the S1 loop below), and routes here — a SEPARATE
 * question/answer round whose text is applied directly to `spec` and never
 * passed through `parseIntentAnswer` at all. A valid intent pick on the S1
 * card therefore still parses as an intent pick (this function is never
 * invoked), and freetext collected here — however it reads — can never be
 * misread as an intent pick (this function's result never reaches that
 * parser). The two paths cannot collide because they are different
 * question/answer round-trips, not different branches of the same one.
 */
// Exported (only) so U1's Set-leak regression test can drive this
// "council-setup"-phase askcard directly against a real CouncilManager
// without standing up the whole runCouncil machinery — see
// src/council/__tests__/council-setup-set-leak.test.ts.
export async function* collectSpecEdit(
  spec: ClarifiedSpec,
  sessionId: string,
  round: number,
  respondToQuestion: QuestionResponder,
): AsyncGenerator<StreamChunk, { problemStatement: string; successCriteria: string[] }, unknown> {
  const topicQuestionId = `council-edit-topic-${sessionId}-${round}`;
  yield {
    type: "council_question",
    content: "",
    councilQuestion: {
      questionId: topicQuestionId,
      phase: "council-setup",
      question: "What should the topic / problem statement actually be?",
      context: `Current: ${spec.problemStatement}\n\nLeave blank to keep it unchanged.`,
      isRequired: false,
      options: [{ label: "Type the corrected topic", value: "", kind: "freetext" }],
      defaultIndex: 0,
    },
  } as StreamChunk;
  const topicAnswer = (await respondToQuestion(topicQuestionId)).trim();
  // U1 — this "council-setup" card is never echoed (its answer is applied
  // directly to `spec`, never printed back), so nothing else will ever
  // consume `wasAnsweredByCard` for this questionId. Drain it here so it
  // cannot linger in CouncilManager's `_cardAnsweredQuestionIds` set.
  respondToQuestion.wasAnsweredByCard?.(topicQuestionId);

  const outcomeQuestionId = `council-edit-outcome-${sessionId}-${round}`;
  yield {
    type: "council_question",
    content: "",
    councilQuestion: {
      questionId: outcomeQuestionId,
      phase: "council-setup",
      question: "What outcome should this run aim for?",
      context: `Current:\n${spec.successCriteria.map((c) => `- ${c}`).join("\n")}\n\nOne per line. Leave blank to keep unchanged.`,
      isRequired: false,
      options: [{ label: "Type the corrected outcome", value: "", kind: "freetext" }],
      defaultIndex: 0,
    },
  } as StreamChunk;
  const outcomeAnswer = (await respondToQuestion(outcomeQuestionId)).trim();
  // U1 — same drain as topicQuestionId above.
  respondToQuestion.wasAnsweredByCard?.(outcomeQuestionId);
  const successCriteria = outcomeAnswer
    ? outcomeAnswer
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
    : [...spec.successCriteria];

  return {
    problemStatement: topicAnswer || spec.problemStatement,
    successCriteria,
  };
}
