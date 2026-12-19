/**
 * hooks/use-live-turn-ui.ts — one job: the live-turn streaming UI: begin/clear/finish a turn's live
 * state, flush streamed assistant text into the transcript, the tool-group lifecycle (open, append
 * calls, record results, close), council-noise stripping and the detached-loop appender, the Telegram
 * turn preview/sync variants of the same, and finalizing the active turn. useLiveTurnUi and
 * useLiveTurnFinalize are each a contiguous run of useAppLogic's hooks called at its original spot
 * (useAgentPrompts sits between them in hook order); params keep their original names so every deps
 * array reads as before.
 */
import { HEARTBEAT_RE } from "../inter-card-heartbeat.js";
import type {
  ChatEntry,
  CouncilInfoCard,
  CouncilMessage,
  CouncilMetaPatch,
  CouncilPhaseEvent,
  CouncilRoundRecord,
  Plan,
  SubagentStatus,
  ToolCall,
  ToolResult,
} from "../../../types/index";
import type { SmoothStream } from "../../streaming/use-smooth-stream.js";
import { isCouncilSurfaceEnabled } from "../../../workflow/flags.js";
import { stripCouncilNoise } from "../../council-preamble.js";
import type { LiveUpdate } from "../../live-state.js";
import { initialPlanQuestionsState, type PlanQuestionsState } from "../../plan";
import { makeTranscriptAppender } from "../../streaming/detached-append.js";
import { streamSmoothEnabled } from "../../streaming/stream-engine.js";
import type { ActiveTurnState, QueuedMessage } from "../../types.js";
import { buildAssistantEntry, buildToolGroupEntry, buildToolResultEntry } from "../../utils/format.js";
import { sanitizeContent } from "../../utils/text.js";
import {
  decorateTelegramEntries,
  getUnflushedTelegramAssistantContent,
  replaceTurnEntries,
} from "../telegram-remnant.js";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useRef } from "react";
import { groupToolEntries } from "../../utils/group-tool-entries.js";
import { reconcileTranscript } from "../../utils/local-entries.js";

export interface LiveTurnUiParams {
  activeTurnRef: RefObject<ActiveTurnState | null>;
  contentAccRef: RefObject<string>;
  councilTopicRef: RefObject<string | undefined>;
  currentToolGroupIdRef: RefObject<string | null>;
  inCouncilPreambleRef: RefObject<boolean>;
  isProcessingRef: RefObject<boolean>;
  lastReasoningRenderTimeRef: RefObject<number>;
  noteStreamGrowth: () => void;
  processMessageRef: RefObject<
    (text: string, displayText?: string, internalActivity?: boolean | "autopilot") => Promise<void> | void
  >;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  reasoningAccRef: RefObject<string>;
  reasoningStartRef: RefObject<number | null>;
  scrollToBottom: () => void;
  setActivePlan: Dispatch<SetStateAction<Plan | null>>;
  setActiveSubagent: Dispatch<SetStateAction<SubagentStatus | null>>;
  setActiveToolCalls: Dispatch<SetStateAction<ToolCall[]>>;
  setCouncilConvene: Dispatch<SetStateAction<string | null>>;
  setCouncilInfoCards: Dispatch<SetStateAction<CouncilInfoCard[]>>;
  setCouncilMessages: Dispatch<SetStateAction<CouncilMessage[]>>;
  setCouncilMeta: Dispatch<SetStateAction<CouncilMetaPatch>>;
  setCouncilPhases: Dispatch<SetStateAction<CouncilPhaseEvent[]>>;
  setCouncilPlaceholders: Dispatch<
    SetStateAction<
      Map<
        string,
        { role: string; side: "left" | "right"; color: string; variant: "participant" | "leader"; detail?: string }
      >
    >
  >;
  setCouncilRounds: Dispatch<SetStateAction<CouncilRoundRecord[]>>;
  setIsProcessing: Dispatch<SetStateAction<boolean>>;
  setLastReasoningElapsedMs: Dispatch<SetStateAction<number>>;
  setLiveTurnSourceLabel: Dispatch<SetStateAction<string | null>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setPqs: (update: LiveUpdate<PlanQuestionsState>) => void;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setReasoningActive: Dispatch<SetStateAction<boolean>>;
  setSelectedRound: Dispatch<SetStateAction<number | null>>;
  setStreamContent: Dispatch<SetStateAction<string>>;
  setStreamReasoning: Dispatch<SetStateAction<string>>;
  smoothStream: SmoothStream;
  startTimeRef: RefObject<number>;
  telegramEntryCountsRef: RefObject<Map<number, number>>;
}

export function useLiveTurnUi(params: LiveTurnUiParams) {
  const {
    activeTurnRef,
    contentAccRef,
    councilTopicRef,
    currentToolGroupIdRef,
    inCouncilPreambleRef,
    isProcessingRef,
    lastReasoningRenderTimeRef,
    noteStreamGrowth,
    processMessageRef,
    queuedMessagesRef,
    reasoningAccRef,
    reasoningStartRef,
    scrollToBottom,
    setActivePlan,
    setActiveSubagent,
    setActiveToolCalls,
    setCouncilConvene,
    setCouncilInfoCards,
    setCouncilMessages,
    setCouncilMeta,
    setCouncilPhases,
    setCouncilPlaceholders,
    setCouncilRounds,
    setIsProcessing,
    setLastReasoningElapsedMs,
    setLiveTurnSourceLabel,
    setMessages,
    setPqs,
    setQueuedMessages,
    setReasoningActive,
    setSelectedRound,
    setStreamContent,
    setStreamReasoning,
    smoothStream,
    startTimeRef,
    telegramEntryCountsRef,
  } = params;
  /**
   * Tear down the LIVE council block (ephemeral debate transcript, info cards,
   * meta, rounds, phases, placeholders).
   *
   * These arrays are append-only and render as a block BELOW the
   * timestamp-sorted messages list, so while they stay populated every newer
   * message renders ABOVE them and reads as "swallowed". Two callers:
   *   - clearLiveTurnUi, at every turn boundary (begin/finalize);
   *   - the `council_collapse` chunk, when a debate hands off to a post-debate
   *     continuation that runs INSIDE the same turn. No turn boundary happens
   *     there, which is why the implementation phase used to stay invisible
   *     until the whole turn ended (user report 2026-07-27).
   * Synthesis is persisted independently as the [Council Decision] system
   * message, so collapsing loses nothing.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: councilTopicRef, setCouncilConvene, setCouncilPhases, setSelectedRound, setCouncilRounds, setCouncilMeta, setCouncilPlaceholders, setCouncilMessages, inCouncilPreambleRef, setCouncilInfoCards are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  const collapseCouncilUi = useCallback(() => {
    setCouncilMessages([]);
    setCouncilInfoCards([]);
    setCouncilMeta({});
    setCouncilConvene(null);
    inCouncilPreambleRef.current = false;
    setCouncilRounds([]);
    setSelectedRound(null);
    setCouncilPlaceholders(new Map());
    // The auto-council path drives councilPhases through the MAIN stream loop,
    // which — unlike the nested /council and /ideal loops — never reset it on
    // turn end. On a hung/watchdog-aborted council turn the running phase never
    // emits its `state:"done"` event, so <CouncilPhaseTimeline> stays frozen at
    // "Council working… elapsed Ns" forever and the session LOOKS hung even after
    // the turn actually finalized (live: reasoning-model hang c1d461439618).
    setCouncilPhases([]);
    councilTopicRef.current = undefined;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: contentAccRef, reasoningAccRef, setLastReasoningElapsedMs, setStreamReasoning, setStreamContent, setReasoningActive, setActiveToolCalls, setLiveTurnSourceLabel, setActiveSubagent, lastReasoningRenderTimeRef, reasoningStartRef are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const clearLiveTurnUi = useCallback(() => {
    setStreamContent("");
    setReasoningActive(false);
    setLastReasoningElapsedMs(0);
    reasoningStartRef.current = null;
    setStreamReasoning("");
    reasoningAccRef.current = "";
    lastReasoningRenderTimeRef.current = 0;
    setActiveToolCalls([]);
    setActiveSubagent(null);
    setLiveTurnSourceLabel(null);
    contentAccRef.current = "";
    smoothStream.reset();
    // Collapse the ephemeral council transcript to the persisted [Council
    // Decision] message on every turn end. Covers auto-council + slash paths.
    collapseCouncilUi();
  }, [collapseCouncilUi, smoothStream]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: isProcessingRef, queuedMessagesRef, setQueuedMessages, setIsProcessing, processMessageRef are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const finishTurnProcessing = useCallback(() => {
    const nextQueued = queuedMessagesRef.current.shift();
    if (nextQueued) {
      setQueuedMessages(queuedMessagesRef.current.map((msg) => msg.displayText));
      // Set isProcessingRef.current = false before calling processMessageRef.current
      // so it doesn't get blocked by the early return guard at the start of processMessage.
      // Since Javascript is single-threaded, this synchronous reset is safe and
      // won't create a race condition window for other inputs.
      isProcessingRef.current = false;
      void processMessageRef.current(nextQueued.text, nextQueued.displayText);
      return;
    }

    isProcessingRef.current = false;
    setIsProcessing(false);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, setIsProcessing, startTimeRef, isProcessingRef, setLiveTurnSourceLabel are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const beginLiveTurn = useCallback(
    (turn: Omit<ActiveTurnState, "latestAssistantText" | "flushedAssistantChars">) => {
      clearLiveTurnUi();
      activeTurnRef.current = {
        ...turn,
        latestAssistantText: "",
        flushedAssistantChars: 0,
      };
      isProcessingRef.current = true;
      setIsProcessing(true);
      setLiveTurnSourceLabel(turn.sourceLabel ?? null);
      startTimeRef.current = Date.now();
    },
    [clearLiveTurnUi],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, contentAccRef, setMessages, setStreamReasoning, reasoningAccRef, setStreamContent, lastReasoningRenderTimeRef are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const flushPendingAssistantMessage = useCallback(() => {
    const activeTurn = activeTurnRef.current;
    if (!activeTurn) return;

    // Smooth path: save everything the engine received (queued lines + pending
    // tail) and stop its tick. finish() also resets it for the next segment.
    // contentAccRef holds the same text (CRLF not normalised).
    const raw = streamSmoothEnabled() && activeTurn.kind !== "telegram" ? smoothStream.finish() : contentAccRef.current;
    const cleaned = sanitizeContent(raw);
    if (!cleaned) {
      contentAccRef.current = "";
      setStreamContent("");
      if (activeTurn.kind === "telegram") {
        activeTurn.flushedAssistantChars = activeTurn.latestAssistantText.length;
      }
      return;
    }

    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(cleaned, {
        modeColor: activeTurn.modeColor,
        remoteKey: activeTurn.remoteKey,
        sourceLabel: activeTurn.sourceLabel,
        reasoning: reasoningAccRef.current || undefined,
      }),
    ]);

    if (activeTurn.kind === "telegram") {
      activeTurn.flushedAssistantChars = activeTurn.latestAssistantText.length;
    }

    contentAccRef.current = "";
    setStreamContent("");
    setStreamReasoning("");
    reasoningAccRef.current = "";
    lastReasoningRenderTimeRef.current = 0;
  }, [smoothStream]);

  // Close the in-progress ToolGroup (if any) and stamp it as done / failed.
  // Declared before applyLocalAssistantDelta so the latter can use it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: currentToolGroupIdRef, setMessages are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const closeCurrentToolGroup = useCallback(() => {
    const groupId = currentToolGroupIdRef.current;
    if (!groupId) return;
    currentToolGroupIdRef.current = null;
    setMessages((prev) =>
      prev.map((m) => {
        if (m.type !== "tool_group" || m.toolGroup?.id !== groupId) return m;
        const failed = m.toolGroup.items.some((it) => it.failed);
        return {
          ...m,
          toolGroup: {
            ...m.toolGroup,
            state: failed ? "failed" : "done",
            finishedAt: Date.now(),
          },
        };
      }),
    );
  }, []);

  const lastFlushRef = useRef<number>(0);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: contentAccRef, setStreamContent are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const flushContent = useCallback(() => {
    setStreamContent(sanitizeContent(contentAccRef.current));
    lastFlushRef.current = Date.now();
    noteStreamGrowth();
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, [noteStreamGrowth]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: contentAccRef, currentToolGroupIdRef are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const applyLocalAssistantDelta = useCallback(
    (delta: string) => {
      // First non-empty assistant text after a tool streak ends that streak —
      // mirrors Claude Code's "Done (N tool uses · ...)" collapse moment.
      if (delta && currentToolGroupIdRef.current) {
        closeCurrentToolGroup();
      }
      contentAccRef.current += delta;
      if (streamSmoothEnabled()) {
        smoothStream.push(delta);
        return;
      }

      const now = Date.now();
      if (now - lastFlushRef.current > 32) {
        flushContent();
      } else if (!flushTimerRef.current) {
        flushTimerRef.current = setTimeout(flushContent, 32);
      }
    },
    [closeCurrentToolGroup, flushContent, smoothStream],
  );

  // Out-of-band text appended to the live local reply (error lines). With the
  // engine on it goes through the engine too: otherwise its next tick would
  // repaint the stream without the error, and finish() would not save it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: contentAccRef, setStreamContent are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const appendLiveLocalText = useCallback(
    (text: string) => {
      contentAccRef.current += text;
      if (streamSmoothEnabled()) {
        smoothStream.push(text);
        return;
      }
      setStreamContent(contentAccRef.current);
    },
    [smoothStream],
  );

  // Two-pane council surface: strip the streamed preamble noise (convene line,
  // dividers, budget, experience-loaded, ↳ echoes) from a content delta so it
  // never reaches the transcript — it is redundant with the sticky banner + rail.
  // Shared by the MAIN stream loop AND the detached /council + /ideal loops, each
  // of which appends council content through its own setMessages updater. The
  // convene reason is promoted to the banner header; the preamble window (opened
  // on the trigger, closed on the first council_round) scopes the bare-↳ echo
  // stripping. Returns the delta unchanged when the surface is off (headless is
  // never here) or nothing matched; returns "" when a delta became whitespace-
  // only after stripping so callers can skip the empty append.
  // biome-ignore lint/correctness/useExhaustiveDependencies: inCouncilPreambleRef, setCouncilConvene are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  const maybeStripCouncilContent = useCallback((raw: string): string => {
    if (!isCouncilSurfaceEnabled() || !raw) return raw;
    const stripped = stripCouncilNoise(raw, inCouncilPreambleRef.current);
    if (stripped.sawTrigger) inCouncilPreambleRef.current = true;
    if (stripped.convene) setCouncilConvene(stripped.convene);
    return stripped.text !== raw && stripped.text.trim().length === 0 ? "" : stripped.text;
  }, []);

  // Smooth release of the detached /ideal and /council content into the last
  // assistant entry (src/ui/streaming/detached-append.ts). One appender per loop;
  // call finish() before anything else writes to the transcript, dispose() in finally.
  // biome-ignore lint/correctness/useExhaustiveDependencies: setMessages is a stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const makeLoopAppender = useCallback(
    () =>
      makeTranscriptAppender({
        update: setMessages,
        afterWrite: noteStreamGrowth,
        build: (content: string) => buildAssistantEntry(content),
        isForeign: (entry) => HEARTBEAT_RE.test((entry.content ?? "").trim()),
      }),
    [noteStreamGrowth],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, contentAccRef are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const applyTelegramAssistantPreview = useCallback(
    (fullContent: string) => {
      const activeTurn = activeTurnRef.current;
      if (!activeTurn || activeTurn.kind !== "telegram") return;

      activeTurn.latestAssistantText = fullContent;
      contentAccRef.current = getUnflushedTelegramAssistantContent(fullContent, activeTurn.flushedAssistantChars);

      const now = Date.now();
      if (now - lastFlushRef.current > 32) {
        flushContent();
      } else if (!flushTimerRef.current) {
        flushTimerRef.current = setTimeout(flushContent, 32);
      }
    },
    [flushContent],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, currentToolGroupIdRef, setMessages, setActiveToolCalls are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const showLiveToolCalls = useCallback(
    (toolCalls: ToolCall[]) => {
      flushPendingAssistantMessage();
      const activeTurn = activeTurnRef.current;
      if (!activeTurn || toolCalls.length === 0) {
        setActiveToolCalls(toolCalls);
        setTimeout(scrollToBottom, 10);
        return;
      }
      // Lazy-open: first tool of a streak creates the group entry; subsequent
      // tool_calls in the same streak are appended in place keyed on id.
      setMessages((prev) => {
        let groupId = currentToolGroupIdRef.current;
        let next = prev;
        if (!groupId) {
          const entry = buildToolGroupEntry({
            modeColor: activeTurn.modeColor,
            remoteKey: activeTurn.remoteKey,
            sourceLabel: activeTurn.sourceLabel,
          });
          groupId = entry.toolGroup!.id;
          currentToolGroupIdRef.current = groupId;
          next = [...prev, entry];
        }
        return next.map((m) => {
          if (m.type !== "tool_group" || m.toolGroup?.id !== groupId) return m;
          const knownIds = new Set(m.toolGroup.items.map((it) => it.toolCall.id));
          const additions = toolCalls
            .filter((tc) => !knownIds.has(tc.id))
            .map((tc) => ({ toolCall: tc, startedAt: Date.now() }));
          if (additions.length === 0) return m;
          return { ...m, toolGroup: { ...m.toolGroup, items: [...m.toolGroup.items, ...additions] } };
        });
      });
      // Keep the legacy ephemeral panel populated as a fallback for code paths
      // (e.g. accessibility, harness queries) that still read activeToolCalls.
      setActiveToolCalls(toolCalls);
      setTimeout(scrollToBottom, 10);
    },
    [flushPendingAssistantMessage, scrollToBottom],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, setActivePlan, setMessages, currentToolGroupIdRef, setActiveToolCalls are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const appendLiveToolResult = useCallback(
    (toolCall: ToolCall, toolResult: ToolResult) => {
      const activeTurn = activeTurnRef.current;
      if (!activeTurn) return;

      const groupId = currentToolGroupIdRef.current;
      if (groupId) {
        // Update the matching item in the active group. If the item is missing
        // (tool_result arrived before tool_call — rare race), append it.
        setMessages((prev) =>
          prev.map((m) => {
            if (m.type !== "tool_group" || m.toolGroup?.id !== groupId) return m;
            const failed = !toolResult.success;
            const finishedAt = Date.now();
            let touched = false;
            const items = m.toolGroup.items.map((it) => {
              if (it.toolCall.id !== toolCall.id) return it;
              touched = true;
              return { ...it, result: toolResult, finishedAt, failed };
            });
            if (!touched) {
              items.push({ toolCall, result: toolResult, startedAt: finishedAt, finishedAt, failed });
            }
            return { ...m, toolGroup: { ...m.toolGroup, items } };
          }),
        );
      } else {
        // Fallback: no active group (e.g. legacy code path) — preserve the
        // pre-grouping behaviour so headless / non-TUI consumers see results.
        setMessages((prev) => [
          ...prev,
          buildToolResultEntry(toolCall, toolResult, {
            modeColor: activeTurn.modeColor,
            remoteKey: activeTurn.remoteKey,
            sourceLabel: activeTurn.sourceLabel,
          }),
        ]);
      }

      if (toolResult.plan?.questions?.length) {
        setActivePlan(toolResult.plan);
        setPqs(initialPlanQuestionsState());
      }

      setActiveToolCalls([]);
      setTimeout(scrollToBottom, 10);
    },
    [scrollToBottom, setPqs],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setMessages, telegramEntryCountsRef are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const syncTelegramTurnEntries = useCallback((activeTurn: ActiveTurnState) => {
    if (activeTurn.kind !== "telegram" || activeTurn.userId === undefined || !activeTurn.remoteKey) return;

    const currentEntries = activeTurn.agent.getChatEntries();
    const syncedCount = telegramEntryCountsRef.current.get(activeTurn.userId) ?? 0;
    if (currentEntries.length <= syncedCount) return;

    const delta = decorateTelegramEntries(currentEntries.slice(syncedCount), activeTurn.userId, activeTurn.remoteKey);
    telegramEntryCountsRef.current.set(activeTurn.userId, currentEntries.length);
    setMessages((prev) => replaceTurnEntries(prev, activeTurn.remoteKey!, delta));
  }, []);
  return {
    finishTurnProcessing,
    syncTelegramTurnEntries,
    clearLiveTurnUi,
    beginLiveTurn,
    applyTelegramAssistantPreview,
    showLiveToolCalls,
    appendLiveToolResult,
    appendLiveLocalText,
    applyLocalAssistantDelta,
    closeCurrentToolGroup,
    collapseCouncilUi,
    flushPendingAssistantMessage,
    maybeStripCouncilContent,
    makeLoopAppender,
  };
}

export interface LiveTurnFinalizeParams {
  activeTurnRef: RefObject<ActiveTurnState | null>;
  clearLiveTurnUi: () => void;
  contentAccRef: RefObject<string>;
  finishTurnProcessing: () => void;
  scrollToBottom: () => void;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setSessionId: Dispatch<SetStateAction<string | null>>;
  setSessionTitle: Dispatch<SetStateAction<string | null>>;
  syncTelegramTurnEntries: (activeTurn: ActiveTurnState) => void;
}

export function useLiveTurnFinalize(params: LiveTurnFinalizeParams) {
  const {
    activeTurnRef,
    clearLiveTurnUi,
    contentAccRef,
    finishTurnProcessing,
    scrollToBottom,
    setMessages,
    setSessionId,
    setSessionTitle,
    syncTelegramTurnEntries,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, contentAccRef, setSessionTitle, setSessionId, setMessages are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const finalizeActiveTurn = useCallback(
    ({ wasInterrupted = false, hadError = false }: { wasInterrupted?: boolean; hadError?: boolean } = {}) => {
      const activeTurn = activeTurnRef.current;
      if (!activeTurn) {
        finishTurnProcessing();
        return;
      }

      const finalContent = sanitizeContent(contentAccRef.current);
      if (!wasInterrupted && finalContent) {
        setMessages((prev) => [
          ...prev,
          buildAssistantEntry(finalContent, {
            modeColor: activeTurn.modeColor,
            remoteKey: activeTurn.remoteKey,
            sourceLabel: activeTurn.sourceLabel,
          }),
        ]);
      }

      if (!wasInterrupted && !hadError) {
        if (activeTurn.kind === "local" && activeTurn.agent.getSessionId()) {
          setMessages((prev) => {
            // Saved history is the base; host-local output (`local` entries:
            // /help, /ideal status, …) was never saved and is merged back in by
            // timestamp, else this rebuild deleted it (see utils/local-entries.ts).
            const fresh = reconcileTranscript(activeTurn.agent.getChatEntries(), prev);
            // The persisted transcript has one tool_result per call and no
            // tool_group, so this resync used to wipe the group the live turn
            // built and leave a flat "→ <tool>" line per call on screen — the
            // state the user actually reads after the answer lands. Re-fold them.
            return groupToolEntries(fresh);
          });
          setSessionTitle(activeTurn.agent.getSessionTitle());
          setSessionId(activeTurn.agent.getSessionId());
        } else if (activeTurn.kind === "telegram") {
          syncTelegramTurnEntries(activeTurn);
        }
      }

      activeTurnRef.current = null;
      clearLiveTurnUi();
      finishTurnProcessing();
      setTimeout(scrollToBottom, 50);
    },
    [clearLiveTurnUi, finishTurnProcessing, scrollToBottom, syncTelegramTurnEntries],
  );
  return { finalizeActiveTurn };
}
