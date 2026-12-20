/**
 * hooks/use-inter-card-heartbeat.ts — one job: start and clear the "⏳ … elapsed Ns" heartbeat entry that
 * fills the gap between council cards (self-terminating after HEARTBEAT_MAX_MS, never shown under 3 s).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { HEARTBEAT_MAX_MS, HEARTBEAT_RE } from "../inter-card-heartbeat.js";
import { buildAssistantEntry } from "../../utils/format.js";
import type { ChatEntry } from "../../../types/index.js";

export interface InterCardHeartbeatParams {
  interCardHeartbeatRef: RefObject<{ interval: NodeJS.Timeout; marker: string } | null>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
}

export function useInterCardHeartbeat(params: InterCardHeartbeatParams) {
  const { interCardHeartbeatRef, setMessages } = params;
  // E2 — start/clear post-answer heartbeat. Renders "⏳ Waiting for next phase...
  // elapsed Ns" as a fresh assistant entry that updates in place every second
  // until the next chunk arrives. clearInterCardHeartbeat is idempotent and is
  // also called from the chunk-loop (line ~3402) and on AskCard cancel.
  // biome-ignore lint/correctness/useExhaustiveDependencies: interCardHeartbeatRef is a stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  const clearInterCardHeartbeat = useCallback(() => {
    const h = interCardHeartbeatRef.current;
    if (!h) return;
    clearInterval(h.interval);
    interCardHeartbeatRef.current = null;
    // Strip the heartbeat assistant entry so the next chunk starts clean. It is
    // usually the last entry, but an askcard answer can insert a `user` message
    // AFTER it (the answer flow runs outside the chunk loop), which left the
    // heartbeat orphaned + frozen in scrollback. Match the precise heartbeat
    // shape (`⏳ ... elapsed Ns`) and remove it wherever it landed in the tail —
    // the shape is distinctive enough not to hit real assistant content.
    setMessages((prev) => {
      // Strip EVERY heartbeat entry, not just the first. The tick below appends a
      // NEW entry whenever the tail is no longer the heartbeat (an askcard answer
      // or a fresh user message lands after it), so a stalled run can leave more
      // than one frozen "⏳ … elapsed Ns" row in scrollback — that is exactly what
      // session 0e2ef2d2b869 showed (8113s above the user message, 8132s below).
      const next = prev.filter((e) => !(e.type === "assistant" && HEARTBEAT_RE.test((e.content ?? "").trim())));
      return next.length === prev.length ? prev : next;
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: interCardHeartbeatRef is a stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  const startInterCardHeartbeat = useCallback(
    (label: string) => {
      clearInterCardHeartbeat();
      const startedAt = Date.now();
      const marker = "⏳ ";
      // Do NOT render the heartbeat immediately. Council phase transitions are
      // frequently sub-second, and an entry that flashes "elapsed 0s" for every
      // short gap is pure noise (this is exactly the "meaningless elapsed 0s" the
      // user reported). Only surface the ticking entry once a gap is long enough
      // to warrant a "still working" reassurance — and never show "0s".
      const MIN_VISIBLE_S = 3;
      const interval = setInterval(() => {
        const elapsedMs = Date.now() - startedAt;
        // Self-terminate rather than tick forever when nobody cleared us. The
        // entry is removed too: a stale "still working" claim is worse than no
        // claim, because it is indistinguishable from a live run.
        if (elapsedMs >= HEARTBEAT_MAX_MS) {
          clearInterCardHeartbeat();
          return;
        }
        const elapsed = Math.floor(elapsedMs / 1000);
        if (elapsed < MIN_VISIBLE_S) return;
        const line = `${marker}${label}... elapsed ${elapsed}s\n`;
        setMessages((prev) => {
          // Update the EXISTING heartbeat wherever it sits — do not assume it is
          // the tail. The old code only matched `prev[len-1]`, so anything
          // appended after it (an askcard answer echo, the next user message)
          // made this branch append a SECOND heartbeat and freeze the first.
          const idx = prev.findIndex((e) => e.type === "assistant" && HEARTBEAT_RE.test((e.content ?? "").trim()));
          if (idx === -1) return [...prev, buildAssistantEntry(line)];
          const hit = prev[idx];
          return [...prev.slice(0, idx), { ...hit, content: line }, ...prev.slice(idx + 1)];
        });
      }, 1_000);
      interCardHeartbeatRef.current = { interval, marker };
    },
    [clearInterCardHeartbeat],
  );
  return { clearInterCardHeartbeat, startInterCardHeartbeat };
}
