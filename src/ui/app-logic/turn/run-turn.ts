import { createTaskListEvents } from "./task-list-events.js";
/**
 * turn/run-turn.ts — one job: run one agent turn for the UI: claim the processing flag and a run id,
 * stream the agent's chunks into the live transcript (text, reasoning, tool calls and results, council and
 * product-loop events), handle the proactive /compact a turn may end with, and finalize or tear down the
 * turn (interrupt, errors, follow-up queue) when the stream ends.
 */
import * as path from "node:path";
import { createCouncilTurnHandlers } from "./council-events.js";
import type { RunTurnCtx } from "./run-turn-ctx.js";
import { buildAssistantEntry, buildUserEntry } from "../../utils/format.js";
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
  const taskList = createTaskListEvents({ setTaskListSnapshot, taskListClearTimerRef });
  taskList.cancelDismissal();
  setTaskListSnapshot(null);
  const council = createCouncilTurnHandlers({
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
  });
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
          case "council_question_withdrawn":
          case "council_preflight":
          case "council_message":
          case "council_info_card":
          case "council_meta":
          case "council_round":
          case "council_status":
          case "council_phase":
            council[chunk.type](chunk);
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
            if (chunk.taskListSnapshot) taskList.update(chunk.taskListSnapshot);
            break;
          case "done":
            if (!turnHadError) taskList.complete();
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
