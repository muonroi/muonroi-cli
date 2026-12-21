/** Apply council stream events to the card, transcript, and progress state captured for one turn. */
import type { StreamChunk } from "../../../types/index.js";
import type { RunTurnCtx } from "./run-turn-ctx.js";
import { makePairKey } from "../../components/bubble-layout.js";
import { upsertPhase } from "../../components/council-phase-timeline.js";
import { initialCardState } from "../../components/council-question-card.js";
import { upsertStatus } from "../../components/council-status-list.js";
import { mapCouncilStatusToSpeakerEvent } from "../../council-harness-event.js";
import { logger } from "../../../utils/logger.js";
import { logUIInteraction } from "../../../storage/index.js";
import { buildPreflightQuestion } from "../../utils/format.js";

type CouncilTurnBindings = Pick<
  RunTurnCtx,
  | "setPendingCouncilQuestionSync"
  | "setCouncilCardStateSync"
  | "agentRuntime"
  | "agent"
  | "pendingCouncilQuestionRef"
  | "clearInterCardHeartbeat"
  | "applyLocalAssistantDelta"
  | "setPendingCouncilPreflight"
  | "setPreflightCardStateSync"
  | "setCouncilMessages"
  | "storeQuote"
  | "setCouncilPlaceholders"
  | "setCouncilInfoCards"
  | "applyCouncilMetaPatch"
  | "applyCouncilRound"
  | "resolveStyle"
  | "getSide"
  | "t"
  | "councilDoneAtRef"
  | "setCouncilStatuses"
  | "setCouncilPhases"
>;

export function createCouncilTurnHandlers({
  setPendingCouncilQuestionSync,
  setCouncilCardStateSync,
  agentRuntime,
  agent,
  pendingCouncilQuestionRef,
  clearInterCardHeartbeat,
  applyLocalAssistantDelta,
  setPendingCouncilPreflight,
  setPreflightCardStateSync,
  setCouncilMessages,
  storeQuote,
  setCouncilPlaceholders,
  setCouncilInfoCards,
  applyCouncilMetaPatch,
  applyCouncilRound,
  resolveStyle,
  getSide,
  t,
  councilDoneAtRef,
  setCouncilStatuses,
  setCouncilPhases,
}: CouncilTurnBindings) {
  return {
    council_question(chunk: StreamChunk) {
      if (chunk.councilQuestion) {
        process.stderr.write(`[app.tsx] RECEIVED council_question: ${chunk.councilQuestion.questionId}\n`);
        const cq = chunk.councilQuestion;
        // Render the card via dedicated state — do NOT bleed text into
        // the assistant stream (that caused the freetext-soup look).
        // Sync ref + React state — ref is checked by the key handler
        // so a fast harness Enter after the askcard-open event lands
        // even before React commits (mirror of councilCardStateRef).
        setPendingCouncilQuestionSync(cq);
        setCouncilCardStateSync(initialCardState(cq));
        // Task 2.3 — emit askcard-open harness event (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-open",
            questionId: cq.questionId,
            question: cq.question,
            phase: cq.phase ?? "clarify",
            optionCount: cq.options?.length ?? 0,
            defaultIndex: cq.defaultIndex,
          });
        } catch (err) {
          logger.debug("ui", "[run-turn] emit council open card event failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_open",
          data: {
            questionId: cq.questionId,
            question: cq.question,
            phase: cq.phase ?? "clarify",
            optionCount: cq.options?.length ?? 0,
            defaultIndex: cq.defaultIndex,
            optionLabels: cq.options?.map((o) => o.label),
            recommendedLabel: cq.options?.[cq.defaultIndex ?? 0]?.label,
          },
        });
      }
    },
    council_question_withdrawn(chunk: StreamChunk) {
      // The waiter that opened a card gave up before an answer
      // arrived (timeout/abort/error). Withdraw it the instant this
      // arrives — never leave a card on screen that looks live while
      // nothing is listening behind it (session 697419024ec8: a card
      // sat 46 minutes past its own timeout and a late answer
      // vanished with no trace once it finally came in).
      if (chunk.councilQuestionWithdrawn) {
        const cqw = chunk.councilQuestionWithdrawn;
        if (pendingCouncilQuestionRef.current?.questionId === cqw.questionId) {
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          clearInterCardHeartbeat();
        }
        applyLocalAssistantDelta(`\n  ⚠ ${cqw.notice}\n`);
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-withdrawn",
            questionId: cqw.questionId,
            reason: cqw.reason,
            notice: cqw.notice,
          });
        } catch (err) {
          logger.debug("ui", "[run-turn] emit council withdraw card event failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_withdrawn",
          data: { questionId: cqw.questionId, reason: cqw.reason, notice: cqw.notice },
        });
      }
    },
    council_preflight(chunk: StreamChunk) {
      if (chunk.councilPreflight) {
        applyLocalAssistantDelta(chunk.content || "");
        setPendingCouncilPreflight(chunk.councilPreflight);
        setPreflightCardStateSync(initialCardState(buildPreflightQuestion(chunk.councilPreflight)));
      }
    },
    council_message(chunk: StreamChunk) {
      if (chunk.councilMessage) {
        const cm = chunk.councilMessage;
        setCouncilMessages((prev) => [...prev, cm]);
        if (cm.kind === "debate" && cm.partner) {
          const pairKey = makePairKey(cm.speaker.role, cm.partner.role);
          storeQuote(pairKey, cm.speaker.role, cm.text);
          setCouncilPlaceholders((prev) => {
            const next = new Map(prev);
            for (const [id, p] of next) {
              if (p.role === cm.speaker.role) next.delete(id);
            }
            return next;
          });
        }
      }
    },
    council_info_card(chunk: StreamChunk) {
      if (chunk.councilInfoCard) {
        const card = chunk.councilInfoCard;
        setCouncilInfoCards((prev) => [...prev, card]);
      }
    },
    council_meta(chunk: StreamChunk) {
      if (chunk.councilMeta) applyCouncilMetaPatch(chunk.councilMeta);
    },
    council_round(chunk: StreamChunk) {
      if (chunk.councilRound) applyCouncilRound(chunk.councilRound);
    },
    council_status(chunk: StreamChunk) {
      if (chunk.councilStatus) {
        const cs = chunk.councilStatus;
        // Placeholder "composing…" bubbles only make sense for debate
        // speaker turns (opening/exchange) that later swap for a real
        // CouncilMessageBubble. For clarify/plan/research/evaluate/
        // synthesis the live status line already covers it, so a
        // placeholder there is redundant noise at council start.
        if (cs.state === "start" && cs.label && (cs.phase === "opening" || cs.phase === "exchange")) {
          const placeholderRole = cs.label;
          const isLeader = /^leader\b/i.test(placeholderRole);
          const styleForRole = isLeader ? null : resolveStyle(placeholderRole);
          const side: "left" | "right" = isLeader
            ? "left"
            : getSide(`placeholder::${placeholderRole}`, placeholderRole);
          setCouncilPlaceholders((prev) => {
            const next = new Map(prev);
            next.set(cs.statusId, {
              role: placeholderRole,
              side,
              color: styleForRole?.color ?? t.councilLeaderBorder,
              variant: isLeader ? "leader" : "participant",
              detail: cs.detail,
            });
            return next;
          });
        }
        if (cs.state === "done" || cs.state === "error") {
          councilDoneAtRef.current.set(cs.statusId, Date.now());
          setCouncilPlaceholders((prev) => {
            const next = new Map(prev);
            next.delete(cs.statusId);
            return next;
          });
        }
        setCouncilStatuses((prev) => upsertStatus(prev, cs));
        // Task 2.2b — emit council-speaker harness event (agent-mode only).
        // Carries state:"tick" + elapsedMs so a harness poller can tell
        // a long-running research phase (alive) from a hung one.
        try {
          agentRuntime?.emitEvent(mapCouncilStatusToSpeakerEvent(cs));
        } catch (err) {
          logger.debug("ui", "[run-turn] emit council status event failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          /* best-effort */
        }
      }
    },
    council_phase(chunk: StreamChunk) {
      if (chunk.councilPhase) {
        const cp = chunk.councilPhase;
        setCouncilPhases((prev) => upsertPhase(prev, cp));
        // Task 2.2 — emit council-step harness event (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "council-step",
            phaseId: cp.phaseId,
            phaseKind: cp.kind,
            state: cp.state,
            label: cp.label,
            elapsedMs: cp.elapsedMs,
          });
        } catch (err) {
          logger.debug("ui", "[run-turn] emit council phase event failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          /* best-effort */
        }
      }
    },
  };
}
