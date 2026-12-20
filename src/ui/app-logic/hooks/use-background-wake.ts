/**
 * hooks/use-background-wake.ts — one job: wake the agent when background jobs report progress (debounced per
 * job, only while idle) and refresh the jobs snapshot.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  backgroundWakeLabel,
  buildBackgroundWakePrompt,
  getProgressWakeDebounceMs,
  isBackgroundAutoWakeEnabled,
  parseWakeNotices,
  shouldWakeForNotices,
} from "../../../utils/background-jobs.js";
import { logger } from "../../../utils/logger.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { ChatEntry } from "../../../types/index.js";

export interface BackgroundWakeParams {
  agent: Agent;
  isProcessingRef: RefObject<boolean>;
  processMessageRef: RefObject<
    (
      text: string,
      displayText?: string | undefined,
      internalActivity?: boolean | "autopilot" | undefined,
    ) => void | Promise<void>
  >;
  refreshBackgroundSnapshot: () => void;
  scrollToBottom: () => void;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
}

export function useBackgroundWake(params: BackgroundWakeParams) {
  const { agent, isProcessingRef, processMessageRef, refreshBackgroundSnapshot, scrollToBottom, setMessages } = params;
  const lastProgressWakeRef = useRef<Map<string, number>>(new Map());
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    let active = true;
    // A consume can outlast the 2s tick (every job lock that never frees costs a
    // ~10.5s timeout). Starting another while one is pending only stacks work.
    let consumeInFlight = false;
    const id = setInterval(() => {
      refreshBackgroundSnapshot();
      // While a turn runs, leave notices queued: the model cannot see a notice
      // claimed mid-turn, and the next turn's pre-stream consume delivers it.
      // Once the turn ends this tick claims it and wakes the agent.
      if (isProcessingRef.current || consumeInFlight) return;
      consumeInFlight = true;
      agent
        .consumeBackgroundNotifications()
        .finally(() => {
          consumeInFlight = false;
        })
        .then((notifications) => {
          if (!active || notifications.length === 0) return;
          setMessages((prev) => [
            ...prev,
            ...notifications.map((message) => ({
              type: "assistant" as const,
              content: message,
              internal: true,
              timestamp: new Date(),
            })),
          ]);
          setTimeout(scrollToBottom, 10);
          // The callback half of "run it in the background": the agent ended
          // its turn instead of waiting, so the finished job starts the next one.
          if (isBackgroundAutoWakeEnabled() && !isProcessingRef.current) {
            // Progress-only batches never wake by default (MUONROI_WAKE_ON_PROGRESS=1
            // restores a per-job debounce); questions and terminal notices always
            // wake. An unwoken notice is already persisted, so the next wake or
            // user turn sees it.
            const progressDebounceMs = getProgressWakeDebounceMs();
            if (shouldWakeForNotices(notifications, lastProgressWakeRef.current, Date.now(), progressDebounceMs)) {
              void processMessageRef.current(
                buildBackgroundWakePrompt(notifications),
                backgroundWakeLabel(notifications),
                true,
              );
            } else {
              logger.info(
                "ui",
                progressDebounceMs === null
                  ? "background wake skipped: progress-only notices never wake"
                  : "background wake deferred: progress debounce",
                { jobIds: parseWakeNotices(notifications).progressJobIds },
              );
            }
          }
        })
        .catch((err: unknown) => {
          logger.warn("ui", "background notification poll failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }, 2000);

    return () => {
      active = false;
      clearInterval(id);
    };
  }, [agent, scrollToBottom, refreshBackgroundSnapshot]);
}
