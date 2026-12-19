/**
 * keys/askcard.ts — one job: handle keys while a council question card owns the keyboard: the
 * askcard (answer, cancel or withdraw a council / ask_user question) and the council preflight card
 * (approve or cleanly cancel the council before the debate).
 */
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { buildAskcardAnswerEntry } from "../../askcard-transcript.js";
import { type CouncilCardState, reduceCardKey } from "../../components/council-question-card.js";
import type { ToastLevel } from "../../components/Toast.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import type { ActiveTurnState } from "../../types.js";
import { buildPreflightQuestion, mapCouncilCardKey } from "../../utils/format.js";
import { COUNCIL_ANSWER_DISMISSED } from "../../../council/types.js";
import { ASK_USER_DISMISSED } from "../../../orchestrator/ask-user.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { SafetyOverrideVerdict } from "../../../orchestrator/safety-askcard.js";
import { logUIInteraction } from "../../../storage/index.js";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index";

export interface AskcardKeyCtx {
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  agentRuntime: AgentModeRuntime | undefined;
  askUserResolversRef: RefObject<Map<string, (answer: string) => void>>;
  clearInterCardHeartbeat: () => void;
  councilCardStateRef: RefObject<CouncilCardState | null>;
  pendingCouncilPreflight: {
    preflightId: string;
    problemStatement: string;
    constraints: string[];
    successCriteria: string[];
    scope: string;
    participants: Array<{ role: string; model: string }>;
    researchNeeded: boolean;
  } | null;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  preflightCardStateRef: RefObject<CouncilCardState | null>;
  pushToast: (level: ToastLevel, text: string) => void;
  safetyOverrideResolversRef: RefObject<Map<string, (verdict: SafetyOverrideVerdict) => void>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setPendingCouncilPreflight: Dispatch<
    SetStateAction<{
      preflightId: string;
      problemStatement: string;
      constraints: string[];
      successCriteria: string[];
      scope: string;
      participants: Array<{ role: string; model: string }>;
      researchNeeded: boolean;
    } | null>
  >;
  setPendingCouncilQuestionSync: (v: CouncilQuestionData | null) => void;
  setPreflightCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  startInterCardHeartbeat: (label: string) => void;
  toolLoopCapResolversRef: RefObject<Map<string, (verdict: "continue" | "stop") => void>>;
}

export function handleAskcardKey(
  key: KeyEvent,
  ctx: AskcardKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    agent,
    agentRuntime,
    askUserResolversRef,
    clearInterCardHeartbeat,
    councilCardStateRef,
    pendingCouncilQuestionRef,
    pushToast,
    safetyOverrideResolversRef,
    setCouncilCardStateSync,
    setMessages,
    setPendingCouncilQuestionSync,
    startInterCardHeartbeat,
    toolLoopCapResolversRef,
  } = ctx;
  // Use ref instead of React state: a synchronous keyboard burst from
  // the harness arriving right after askcard-open emit can race React's
  // batched setState commit. Ref is updated synchronously in
  // setPendingCouncilQuestionSync so the handler sees the new question
  // immediately. (Mirror of councilCardStateRef pattern.)
  const pendingQuestion = pendingCouncilQuestionRef.current;
  if (pendingQuestion && councilCardStateRef.current && modalOwnsKeyboard(modalOwnerNow, "askcard")) {
    const cardKey = mapCouncilCardKey(key);
    if (cardKey) {
      // Mark the key consumed BEFORE mutating card state: the renderer's
      // internal Escape listener (onInternalKey → interruptActiveRun) runs
      // AFTER this handler in the same dispatch, and by then the cancel
      // branch below has already nulled pendingCouncilQuestionRef — so the
      // ref guard alone can't tell "card just handled this Esc" from "no
      // card at all", and Stage 2 wiped the whole debate transcript
      // (live-verified stack trace 2026-07-06).
      key.preventDefault?.();
      key.stopPropagation?.();
      const result = reduceCardKey(pendingQuestion, councilCardStateRef.current, cardKey);
      setCouncilCardStateSync(result.state);
      if (result.emit?.type === "answer") {
        const qid = pendingQuestion.questionId;
        const ans = result.emit.answer;
        // Tool-loop-cap askcards bypass the council answer machinery — the
        // verdict resolves a stored Promise that's awaited inside the
        // streamText stopWhen predicate. Drain the resolver, emit the
        // harness event, and return so the council path doesn't see this.
        if (pendingQuestion.phase === "tool-loop-cap") {
          const resolver = toolLoopCapResolversRef.current.get(qid);
          toolLoopCapResolversRef.current.delete(qid);
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          const verdict = ans.text === "continue" ? "continue" : "stop";
          resolver?.(verdict);
          try {
            agentRuntime?.emitEvent({
              t: "event",
              kind: "askcard-answered",
              questionId: qid,
              answerKind: ans.kind ?? "choice",
              answerText: verdict,
            });
          } catch {
            /* best-effort */
          }
          logUIInteraction(agent.getSessionId() ?? undefined, {
            subtype: "askcard_answered",
            data: { questionId: qid, answerKind: "choice", answerText: verdict },
          });
          return;
        }
        // Safety-override askcard: resolve the stored promise with the
        // user's verdict (allow-once / allow-session / block).
        if (pendingQuestion.phase === "safety-override") {
          const resolver = safetyOverrideResolversRef.current.get(qid);
          safetyOverrideResolversRef.current.delete(qid);
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          let parsed: SafetyOverrideVerdict;
          if (ans.text === "allow-once" || ans.text === "allow-session") {
            parsed = { action: ans.text };
          } else {
            parsed = { action: "block" };
          }
          resolver?.(parsed);
          try {
            agentRuntime?.emitEvent({
              t: "event",
              kind: "askcard-answered",
              questionId: qid,
              answerKind: ans.kind ?? "choice",
              answerText: ans.text,
            });
          } catch {
            /* best-effort */
          }
          logUIInteraction(agent.getSessionId() ?? undefined, {
            subtype: "askcard_answered",
            data: { questionId: qid, answerKind: "choice", answerText: ans.text },
          });
          return;
        }
        // ask_user askcard: resolve the stored promise with the user's
        // answer string (option value or free text) — becomes the tool result.
        if (pendingQuestion.phase === "ask-user") {
          const resolver = askUserResolversRef.current.get(qid);
          askUserResolversRef.current.delete(qid);
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          resolver?.(ans.text);
          try {
            agentRuntime?.emitEvent({
              t: "event",
              kind: "askcard-answered",
              questionId: qid,
              answerKind: ans.kind ?? "choice",
              answerText: ans.text,
            });
          } catch {
            /* best-effort */
          }
          logUIInteraction(agent.getSessionId() ?? undefined, {
            subtype: "askcard_answered",
            data: { questionId: qid, answerKind: ans.kind ?? "choice", answerText: ans.text },
          });
          return;
        }
        // Resolve the label of the option that was selected. For "choice"
        // and "freetext" the option index lives on the card state; for
        // "chat" the user typed a free reply and there is no option to
        // reference. The label gives forensics tooling the recommendation
        // value next to the bare answerText (e.g. "accept" vs. the actual
        // recommendation string "Recommended: 'saas' — …").
        const cardOptions = pendingQuestion.options ?? [];
        const cardIdx = councilCardStateRef.current?.idx ?? -1;
        const selectedOptionLabel =
          ans.kind === "choice" || ans.kind === "freetext" ? cardOptions[cardIdx]?.label : undefined;
        setPendingCouncilQuestionSync(null);
        setCouncilCardStateSync(null);
        const respondResult = agent.respondToCouncilQuestion(qid, ans.text, pendingQuestion.question);
        if (respondResult?.stale) {
          // A race: the backend already withdrew this question (timeout,
          // abort, or the run ending) before this keypress reached it —
          // the card should already be gone by the time this can happen
          // (the council_question_withdrawn handler clears it), so this is
          // defense-in-depth, not the normal path. Never apply it silently
          // (session 697419024ec8 measured exactly this vanishing): tell
          // the user, log it distinctly, and stop before any of the
          // normal echo/heartbeat/askcard-answered bookkeeping runs.
          pushToast("warn", "This question was already withdrawn — your answer was not applied.");
          logUIInteraction(agent.getSessionId() ?? undefined, {
            subtype: "askcard_answered_stale",
            data: {
              questionId: qid,
              answerKind: ans.kind ?? "choice",
              answerText: ans.text,
              reason: respondResult.staleReason,
            },
          });
          return;
        }
        // Suppress the transcript echo for no-op "Skip — leave as-is" choices:
        // they contribute nothing, and a post-debate refine over N sections
        // produces N blank "· Skip" user rows (transcript garbage — see the
        // 2217600e1f27 export). Every real answer / non-skip choice still echoes.
        const isNoopSkip = ans.kind === "choice" && !ans.text.trim() && /^skip\b/i.test(selectedOptionLabel ?? "");
        if (!isNoopSkip) {
          // U1 — ONE transcript record pairing the question (muted
          // sourceLabel) with the answer (content), instead of an
          // answer-only bubble. The council generator's own echo is
          // gated off for this questionId (QuestionResponder
          // .wasAnsweredByCard) so the record is not duplicated.
          setMessages((prev) => [
            ...prev,
            buildAskcardAnswerEntry(pendingQuestion, ans, {
              selectedOptionLabel,
              questionId: pendingQuestion.question?.match(/^Question:\s*(\w+)/)?.[1],
            }),
          ]);
        }
        // E2 — start a heartbeat while we wait for the NEXT chunk from
        // /ideal (next AskCard, council phase tick, or sprint stage event).
        // chunk loop clears it on first arrival.
        startInterCardHeartbeat("Waiting for next phase");
        // Task 2.4 — emit askcard-answered harness event (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-answered",
            questionId: qid,
            answerKind: ans.kind ?? "choice",
            answerText: ans.text,
          });
        } catch {
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_answered",
          data: {
            questionId: qid,
            answerKind: ans.kind ?? "choice",
            answerText: ans.text,
            ...(selectedOptionLabel ? { selectedOptionLabel } : {}),
          },
        });
      } else if (result.emit?.type === "cancel") {
        const qid = pendingQuestion.questionId;
        // Tool-loop-cap cancel → treat as "stop" (user wants out, not loop).
        if (pendingQuestion.phase === "tool-loop-cap") {
          const resolver = toolLoopCapResolversRef.current.get(qid);
          toolLoopCapResolversRef.current.delete(qid);
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          clearInterCardHeartbeat();
          resolver?.("stop");
          try {
            agentRuntime?.emitEvent({ t: "event", kind: "askcard-cancel", questionId: qid });
          } catch {
            /* best-effort */
          }
          return;
        }
        // Safety-override cancel → treat as "block" (user wants out).
        if (pendingQuestion.phase === "safety-override") {
          const resolver = safetyOverrideResolversRef.current.get(qid);
          safetyOverrideResolversRef.current.delete(qid);
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          clearInterCardHeartbeat();
          resolver?.({ action: "block" });
          try {
            agentRuntime?.emitEvent({ t: "event", kind: "askcard-cancel", questionId: qid });
          } catch {
            /* best-effort */
          }
          return;
        }
        // ask_user cancel (Esc) → resolve with the dismissed sentinel; the
        // agent reads it and decides its own follow-up (never CLI-forced).
        if (pendingQuestion.phase === "ask-user") {
          const resolver = askUserResolversRef.current.get(qid);
          askUserResolversRef.current.delete(qid);
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          clearInterCardHeartbeat();
          resolver?.(ASK_USER_DISMISSED);
          try {
            agentRuntime?.emitEvent({ t: "event", kind: "askcard-cancel", questionId: qid });
          } catch {
            /* best-effort */
          }
          return;
        }
        setPendingCouncilQuestionSync(null);
        setCouncilCardStateSync(null);
        clearInterCardHeartbeat();
        // Send the DISMISSED sentinel, not "". The post-debate switch now
        // reads an empty submit as "take the recommended option" (that is the
        // fix for the answer silently vanishing); an Esc must stay a no-op,
        // and both used to be indistinguishable at the council side.
        // U1 — passing the question text here also marks this dismissal
        // "answered via card" (QuestionResponder.wasAnsweredByCard), so a
        // dismissed card now leaves NO transcript trace instead of the old
        // blank "  ↳ " line — intended: nothing was actually answered.
        const dismissResult = agent.respondToCouncilQuestion(qid, COUNCIL_ANSWER_DISMISSED, pendingQuestion.question);
        if (dismissResult?.stale) {
          // The question was already withdrawn before this dismissal reached
          // the backend — a no-op either way, but still recorded distinctly
          // rather than folded into a normal askcard_cancel row (No Silent
          // Catch: a stale gesture must be diagnosable, not indistinguishable
          // from an ordinary dismissal).
          logUIInteraction(agent.getSessionId() ?? undefined, {
            subtype: "askcard_answered_stale",
            data: {
              questionId: qid,
              answerKind: "dismiss",
              answerText: COUNCIL_ANSWER_DISMISSED,
              reason: dismissResult.staleReason,
            },
          });
          return;
        }
        // Task 2.4 — emit askcard-cancel harness event (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-cancel",
            questionId: qid,
          });
        } catch {
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_cancel",
          data: { questionId: qid },
        });
      }
      return;
    }
  }
  return PASS;
}

export function handleCouncilPreflightKey(
  key: KeyEvent,
  ctx: AskcardKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    activeTurnRef,
    agent,
    pendingCouncilPreflight,
    preflightCardStateRef,
    setPendingCouncilPreflight,
    setPreflightCardStateSync,
  } = ctx;
  if (
    pendingCouncilPreflight &&
    preflightCardStateRef.current &&
    modalOwnsKeyboard(modalOwnerNow, "askcard-preflight")
  ) {
    const cardKey = mapCouncilCardKey(key);
    if (cardKey) {
      const synthetic = buildPreflightQuestion(pendingCouncilPreflight);
      const result = reduceCardKey(synthetic, preflightCardStateRef.current, cardKey);
      setPreflightCardStateSync(result.state);
      if (result.emit?.type === "answer") {
        const pid = pendingCouncilPreflight.preflightId;
        const value = result.emit.answer.text;
        setPendingCouncilPreflight(null);
        setPreflightCardStateSync(null);
        agent.respondToCouncilPreflight(pid, value === "approve");
      } else if (result.emit?.type === "cancel") {
        const pid = pendingCouncilPreflight.preflightId;
        setPendingCouncilPreflight(null);
        setPreflightCardStateSync(null);
        // F4 — Esc on the preflight card is a CLEAN CANCEL of the whole
        // council, not a plan rejection. The council entrypoint loops
        // `while (!approved)`, so respondToPreflight(false) ALONE just re-runs
        // clarification (or, on auto-council with skipClarification, re-shows
        // the same card) — there was no way out ("no clean cancel"). Its only
        // real exit is a post-await userAborted() check. Abort FIRST so that
        // check is true when the generator resumes, THEN resolve the preflight
        // false to unblock the await. Safe here — preflight is pre-debate, so
        // there is no live transcript to wipe (unlike the mid-debate question
        // card the global Esc handler deliberately shields).
        const activeAgent = activeTurnRef.current?.agent ?? agent;
        activeAgent.abort();
        agent.respondToCouncilPreflight(pid, false);
      }
      return;
    }
    // Y/N quick-keys preserved for muscle memory
    if (key.sequence === "y" || key.sequence === "Y") {
      const pid = pendingCouncilPreflight.preflightId;
      setPendingCouncilPreflight(null);
      setPreflightCardStateSync(null);
      agent.respondToCouncilPreflight(pid, true);
      return;
    }
    if (key.sequence === "n" || key.sequence === "N") {
      const pid = pendingCouncilPreflight.preflightId;
      setPendingCouncilPreflight(null);
      setPreflightCardStateSync(null);
      agent.respondToCouncilPreflight(pid, false);
      return;
    }
    return;
  }
  return PASS;
}
