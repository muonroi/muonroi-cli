/**
 * turn/run-turn.ts — one job: run one agent turn for the UI: claim the processing flag and a run id,
 * stream the agent's chunks into the live transcript (text, reasoning, tool calls and results, council and
 * product-loop events), handle the proactive /compact a turn may end with, and finalize or tear down the
 * turn (interrupt, errors, follow-up queue) when the stream ends.
 */
import * as path from "node:path";
import type { RunTurnCtx } from "./run-turn-ctx.js";
import { makePairKey } from "../../components/bubble-layout.js";
import { upsertPhase } from "../../components/council-phase-timeline.js";
import { initialCardState } from "../../components/council-question-card.js";
import { upsertStatus } from "../../components/council-status-list.js";
import { mapCouncilStatusToSpeakerEvent } from "../../council-harness-event.js";
import { buildAssistantEntry, buildPreflightQuestion, buildUserEntry } from "../../utils/format.js";
import { groupToolEntries } from "../../utils/group-tool-entries.js";
import { recordInternalExperience } from "../../utils/internal-activity.js";
import { deliberateCompact } from "../../../flow/compaction/index.js";
import { createCompactionSummaryMessage } from "../../../orchestrator/compaction.js";
import {
  buildCompactResumeMessage,
  detectProactiveCompactRequest,
} from "../../../orchestrator/proactive-compact-detector.js";
import { deriveHaltRecommendation } from "../../../product-loop/halt-recommendation.js";
import { appendCompaction, getNextMessageSequence, logUIInteraction } from "../../../storage/index.js";
import { logger } from "../../../utils/logger.js";

export async function runTurn(
  text: string,
  displayText: string | undefined,
  images: { path: string; mediaType: string; base64: string }[] | undefined,
  internalActivity: boolean | "autopilot",
  ctx: RunTurnCtx,
): Promise<void> {
  const {
    activeRunIdRef,
    activeTurnRef,
    agent,
    agentRuntime,
    appendLiveLocalText,
    appendLiveToolResult,
    applyCouncilMetaPatch,
    applyCouncilRound,
    applyLocalAssistantDelta,
    beginLiveTurn,
    clearInterCardHeartbeat,
    closeCurrentToolGroup,
    collapseCouncilUi,
    contentAccRef,
    coordinatorRef,
    councilDoneAtRef,
    finalizeActiveTurn,
    flushPendingAssistantMessage,
    getSide,
    idealAutopilotStepRef,
    interruptedRunIdRef,
    isProcessingRef,
    lastReasoningRenderTimeRef,
    maybeStripCouncilContent,
    modeInfoRef,
    modelRef,
    openHaltCard,
    pendingCouncilQuestionRef,
    processMessageRef,
    pushToast,
    reasoningAccRef,
    reasoningStartRef,
    resolveStyle,
    scrollToBottom,
    sessionTitle,
    setActiveEeYield,
    setApiKeyError,
    setCouncilCardStateSync,
    setCouncilInfoCards,
    setCouncilMessages,
    setCouncilPhases,
    setCouncilPlaceholders,
    setCouncilStatuses,
    setIsProcessing,
    setLastReasoningElapsedMs,
    setMessages,
    setPendingCouncilPreflight,
    setPendingCouncilQuestionSync,
    setPreflightCardStateSync,
    setReasoningActive,
    setSessionTitle,
    setShowApiKeyModal,
    setStreamReasoning,
    setTaskListSnapshot,
    showApiKeyModalRef,
    showLiveToolCalls,
    storeQuote,
    t,
    taskListClearTimerRef,
  } = ctx;
  if (!text.trim() || isProcessingRef.current) return;
  if (taskListClearTimerRef.current) {
    clearTimeout(taskListClearTimerRef.current);
    taskListClearTimerRef.current = null;
  }
  setTaskListSnapshot(null);
  const runId = ++activeRunIdRef.current;
  const isStale = () => activeRunIdRef.current !== runId;
  isProcessingRef.current = true;
  setIsProcessing(true);

  // No turn is in flight here (guarded above), so an aborted controller still
  // on the agent is the corpse of a killed turn — drop it or this turn throws
  // in its routing preamble before it records anything.
  agent.releaseStaleAbort();

  const sessionInfo = agent.getSessionInfo();
  if (sessionInfo?.updatedAt) {
    const lastUpdated = new Date(sessionInfo.updatedAt).getTime();
    const diffMs = Date.now() - lastUpdated;
    const diffMins = Math.floor(diffMs / (60 * 1000));
    if (diffMins >= 10) {
      pushToast("info", `Đang tiếp tục phiên sau ${diffMins} phút không hoạt động.`);
    }
  }

  if (!sessionTitle && !internalActivity)
    agent
      .generateTitle((displayText ?? text).trim())
      .then(setSessionTitle)
      .catch(() => {});
  await coordinatorRef.current.run(async () => {
    const color = modeInfoRef.current.color;
    beginLiveTurn({ kind: "local", agent, modeColor: color });
    setMessages((prev) => [
      ...prev,
      buildUserEntry((displayText ?? text).trim(), { modeColor: color, internal: internalActivity === true }),
    ]);
    setTimeout(scrollToBottom, 50);
    await new Promise((r) => setTimeout(r, 0));
    let turnHadError = false;
    let turnErrorText = "";
    // True while every error this turn was a turn-watchdog kill (transient) — the
    // /ideal autopilot retries such a turn instead of ending the run.
    let turnErrorsAllWatchdog = true;
    let turnHadAuthError = false;
    try {
      // Main retains the full EE guidance; UI decoration is file-only.
      setActiveEeYield(recordInternalExperience);
      for await (const chunk of agent.processMessage(text.trim(), undefined, images, {
        internalActivity: internalActivity === true,
        autopilotContinuation: internalActivity === "autopilot",
      })) {
        // A council spliced into a NORMAL agent turn (convene_council /
        // auto-council route through tool-engine's runCouncilV2, not through
        // the /council or /ideal slash loops) delivers its chunks here. This
        // was the one chunk loop that never tore down the "Waiting for next
        // phase" heartbeat started by the askcard-answer handler, so it
        // ticked past the end of the run — 2h15m in session 0e2ef2d2b869.
        clearInterCardHeartbeat();
        if (isStale()) {
          break;
        }

        switch (chunk.type) {
          case "content": {
            // Reasoning streak ended (model started speaking). Stamp the
            // elapsed time so the pill can replace the live "Thinking…"
            // indicator.
            if (reasoningStartRef.current !== null) {
              setLastReasoningElapsedMs(Date.now() - reasoningStartRef.current);
              reasoningStartRef.current = null;
              setReasoningActive(false);
              setStreamReasoning(reasoningAccRef.current);
            }
            applyLocalAssistantDelta(maybeStripCouncilContent(chunk.content || ""));
            break;
          }
          case "council_collapse":
            // See collapseCouncilUi — the post-debate continuation runs in
            // this same turn, so nothing else tears the block down in time.
            collapseCouncilUi();
            break;
          case "toast":
            // Ephemeral notice — flash it, do NOT append to the persisted
            // assistant message (that was the old "message thừa ở console"
            // the user reported: transient status stuck permanently in log).
            if (chunk.content) {
              pushToast(chunk.toastLevel ?? "info", chunk.content);
            }
            break;
          case "reasoning":
            if (reasoningStartRef.current === null) {
              reasoningStartRef.current = Date.now();
              setReasoningActive(true);
            }
            if (chunk.content) {
              reasoningAccRef.current += chunk.content;
              const now = Date.now();
              if (now - lastReasoningRenderTimeRef.current > 150) {
                setStreamReasoning(reasoningAccRef.current);
                lastReasoningRenderTimeRef.current = now;
              }
            }
            break;
          case "tool_calls":
            if (reasoningStartRef.current !== null) {
              setLastReasoningElapsedMs(Date.now() - reasoningStartRef.current);
              reasoningStartRef.current = null;
              setReasoningActive(false);
              setStreamReasoning(reasoningAccRef.current);
            }
            if (chunk.toolCalls) {
              showLiveToolCalls(chunk.toolCalls);
            }
            break;
          case "tool_result":
            if (chunk.toolCall && chunk.toolResult) {
              appendLiveToolResult(chunk.toolCall, chunk.toolResult);
            }
            break;
          case "structured_response":
            if (chunk.structuredResponse) {
              flushPendingAssistantMessage();
              setMessages((prev) => [
                ...prev,
                {
                  type: "structured_response" as const,
                  content: "",
                  timestamp: new Date(),
                  modeColor: activeTurnRef.current?.modeColor,
                  structuredResponse: chunk.structuredResponse,
                },
              ]);
              setTimeout(scrollToBottom, 10);
            }
            break;
          case "council_question":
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
              } catch {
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
            break;
          case "council_question_withdrawn":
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
              } catch {
                /* best-effort */
              }
              logUIInteraction(agent.getSessionId() ?? undefined, {
                subtype: "askcard_withdrawn",
                data: { questionId: cqw.questionId, reason: cqw.reason, notice: cqw.notice },
              });
            }
            break;
          case "council_preflight":
            if (chunk.councilPreflight) {
              applyLocalAssistantDelta(chunk.content || "");
              setPendingCouncilPreflight(chunk.councilPreflight);
              setPreflightCardStateSync(initialCardState(buildPreflightQuestion(chunk.councilPreflight)));
            }
            break;
          case "council_message":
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
            break;
          case "council_info_card":
            if (chunk.councilInfoCard) {
              const card = chunk.councilInfoCard;
              setCouncilInfoCards((prev) => [...prev, card]);
            }
            break;
          case "council_meta":
            if (chunk.councilMeta) applyCouncilMetaPatch(chunk.councilMeta);
            break;
          case "council_round":
            if (chunk.councilRound) applyCouncilRound(chunk.councilRound);
            break;
          case "council_status":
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
              } catch {
                /* best-effort */
              }
            }
            break;
          case "council_phase":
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
              } catch {
                /* best-effort */
              }
            }
            break;
          case "error":
            turnHadError = true;
            turnErrorText ||= (chunk.content || "Unknown error").slice(0, 300);
            if (!chunk.isWatchdogStall) turnErrorsAllWatchdog = false;
            if (chunk.isAuthError) {
              turnHadAuthError = true;
            }
            appendLiveLocalText(`\n${chunk.content || "Unknown error"}`);
            agentRuntime?.emitEvent({
              t: "event",
              kind: "toast",
              level: "error",
              text: chunk.content || "Unknown error",
            });
            break;
          case "experience_warning":
          case "experience_injected":
            recordInternalExperience(chunk);
            break;
          case "halt":
            if (chunk.haltChunk) {
              openHaltCard(chunk.haltChunk);
              logUIInteraction(agent.getSessionId() ?? undefined, {
                subtype: "halt_card_open",
                data: {
                  reason: chunk.haltChunk.reason,
                  optionCount: chunk.haltChunk.recovery_options.length,
                  optionIds: chunk.haltChunk.recovery_options.map((o) => o.id),
                  recommended: deriveHaltRecommendation(chunk.haltChunk).optionId,
                },
              });
            }
            break;
          case "task_list_update":
            if (chunk.taskListSnapshot) {
              // Clear any pending auto-collapse — a fresh update means the
              // agent is still working, even if the previous snapshot was
              // already 100% done.
              if (taskListClearTimerRef.current) {
                clearTimeout(taskListClearTimerRef.current);
                taskListClearTimerRef.current = null;
              }
              setTaskListSnapshot(chunk.taskListSnapshot);
              // Auto-collapse 2s after 100% completion so finished lists
              // don't linger on screen.
              const c = chunk.taskListSnapshot.counts;
              if (c.total > 0 && c.completed === c.total) {
                taskListClearTimerRef.current = setTimeout(() => {
                  setTaskListSnapshot(null);
                  taskListClearTimerRef.current = null;
                }, 2000);
              }
            }
            break;
          case "done":
            if (turnHadError) {
              break;
            }
            // Auto-complete any remaining non-completed todos when the turn ends.
            // Models often write the initial todo list but forget to call todo_write
            // again with all items marked "completed" at the end of the task.
            // This synthetic update marks every item completed and starts the 2s
            // auto-hide timer — same UX as if the model had done it explicitly.
            setTaskListSnapshot((prev) => {
              if (!prev) return prev;
              const allDone = prev.items.every((it) => it.status === "completed");
              if (allDone) return prev; // nothing to do
              const items = prev.items.map((it) =>
                it.status === "completed" ? it : { ...it, status: "completed" as const },
              );
              const total = items.length;
              // Schedule auto-hide after 2s (same as explicit 100% completion path)
              if (taskListClearTimerRef.current) clearTimeout(taskListClearTimerRef.current);
              taskListClearTimerRef.current = setTimeout(() => {
                setTaskListSnapshot(null);
                taskListClearTimerRef.current = null;
              }, 2000);
              return { items, counts: { completed: total, inProgress: 0, pending: 0, total }, ts: Date.now() };
            });
            break;
        }
      }
    } catch (turnErr) {
      turnHadError = true;
      turnErrorsAllWatchdog = false;
      // A turn that throws used to leave only "An unexpected error occurred." on
      // screen and nothing in any log (session 7f24048ad75d: 21 turns died this way).
      const turnErrMessage = turnErr instanceof Error ? turnErr.message : String(turnErr);
      turnErrorText ||= `unexpected error: ${turnErrMessage}`.slice(0, 300);
      logger.error("ui", "processMessage turn threw", {
        message: turnErrMessage,
        stack: (turnErr as Error)?.stack?.split("\n").slice(0, 3),
      });
      if (!isStale()) {
        const shown = `An unexpected error occurred: ${turnErrMessage.slice(0, 200)}`;
        appendLiveLocalText(`\n${shown}`);
        agentRuntime?.emitEvent({
          t: "event",
          kind: "toast",
          level: "error",
          text: shown,
        });
      }
    } finally {
      // Defensive: if the stream ends mid-tool-streak (no trailing text
      // chunk), still close the group so it renders as "done" instead of
      // forever-active. Failed items keep the group expanded via state.
      closeCurrentToolGroup();
      setActiveEeYield(null);
      // The turn is over — nothing can arrive to clear a heartbeat that the
      // last askcard answer armed. Mirrors the /council loop's finally.
      clearInterCardHeartbeat();
    }
    const wasInterrupted = interruptedRunIdRef.current === runId;
    if (isStale()) {
      contentAccRef.current = "";
      return;
    }

    if (turnHadAuthError) {
      setApiKeyError("Your API key is invalid or expired. Please enter a new key.");
      setShowApiKeyModal(true);
      showApiKeyModalRef.current = true;
    }

    if (!isStale()) {
      finalizeActiveTurn({ wasInterrupted, hadError: turnHadError });

      // If the agent proactively requested compaction (ended its turn with a
      // `/compact` line — e.g. it felt context getting heavy), run the REAL
      // compaction pass and then AUTO-RESUME the task, so a long task is
      // never left stranded. Note: processMessage does NOT route slash
      // commands (it streams text to the model), so the compaction must be
      // performed inline here — not by re-dispatching "/compact" as a prompt.
      const finalContent = contentAccRef.current.trim();
      // A turn of an armed /ideal run ended: the host decides whether to start the
      // next one. Not for a proactive compaction — its resume turn ends through here.
      if (!wasInterrupted && !finalContent.startsWith("/compact"))
        idealAutopilotStepRef.current({
          error: turnHadError ? turnErrorText : null,
          transient: turnHadError && turnErrorsAllWatchdog,
        });
      if (finalContent.startsWith("/compact")) {
        const _pc = detectProactiveCompactRequest(finalContent);
        const _resume = buildCompactResumeMessage(_pc.instructions);
        setTimeout(() => {
          void (async () => {
            try {
              const flowDir = path.join(agent.getCwd(), ".muonroi-flow");
              const cr = await deliberateCompact(
                flowDir,
                agent.getMessages(),
                "",
                4096,
                // processMessage's deps omit `model`, so the closure can hold the id from
                // before a /model switch; modelRef is synced on every render.
                modelRef.current,
                _pc.instructions ?? undefined,
              );
              const sessionId = agent.getSessionId();
              if (sessionId) {
                const nextSeq = getNextMessageSequence(sessionId);
                appendCompaction(sessionId, nextSeq, cr.summary, cr.tokensBeforeCompress);
              }
              agent.setMessages([createCompactionSummaryMessage(cr.summary)]);
              await agent.carryDelegationLedgerAfterCompaction();
              setMessages(groupToolEntries(agent.getChatEntries()));
              setMessages((prev) => [
                ...prev,
                buildAssistantEntry(
                  `⋯ Đã tự nén ngữ cảnh (${cr.tokensBeforeCompress} → ${cr.tokensAfterCompress} tokens, giữ ${cr.decisionsExtracted} quyết định; kết quả tool vẫn rehydrate được qua ee_query). Tiếp tục tác vụ...`,
                ),
              ]);
            } catch (e) {
              logger.error("ui", "proactive compaction failed", {
                message: (e as Error)?.message,
                stack: (e as Error)?.stack?.split("\n").slice(0, 3),
              });
              setMessages((prev) => [...prev, buildAssistantEntry(`Compaction failed: ${e}`)]);
            }
            // Resume the task with the fresh compacted context so the long
            // task continues without the user having to type "tiếp tục".
            if (processMessageRef.current) void processMessageRef.current(_resume);
          })();
        }, 100);
      }
    }
    if (wasInterrupted) {
      interruptedRunIdRef.current = null;
    }
  });
}
