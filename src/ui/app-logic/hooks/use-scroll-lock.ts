/**
 * hooks/use-scroll-lock.ts — one job: own transcript scroll-lock (MUONROI_SCROLL_LOCK): the lock state
 * and its ref mirrors (useScrollLock) and the soft/hard scroll actions that engage, refresh and retire the
 * jump-to-latest pill (useScrollLockActions). Two hooks because useAppLogic's context-rail state sits
 * between the two runs in hook order; each is a contiguous run called at its original spot, and params keep
 * their original names so every deps array reads as before.
 */
import type { ScrollBoxRenderable } from "@opentui/core";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { ChatEntry } from "../../../types/index";
import { isScrollLockEnabled } from "../../../workflow/flags.js";

export interface ScrollLockParams {
  messages: ChatEntry[];
}

export function useScrollLock(params: ScrollLockParams) {
  const { messages } = params;
  // Scroll-lock (MUONROI_SCROLL_LOCK): while the user has scrolled up to read,
  // suppress forced `scrollToBottom()` yanks and surface a jump-to-latest pill.
  // Count of new appends suppressed since the user left the bottom.
  const newSinceLockRef = useRef(0);
  const [newSinceLock, setNewSinceLock] = useState(0);
  const [scrollLockedAway, setScrollLockedAway] = useState(false);
  // Transcript length when the user last left the bottom. The pill counts new
  // *entries* against this watermark. It must NOT count scrollToBottom() calls:
  // those fire per 32ms stream flush and per tool event, so a single streaming
  // answer used to push the pill into the hundreds ("251 new below").
  const lockedAtCountRef = useRef(0);
  // Ref mirror of scrollLockedAway so the scroll helpers can read the current
  // lock state synchronously (React state lags a render behind).
  const lockedAwayRef = useRef(false);
  const messageCountRef = useRef(0);
  useEffect(() => {
    messageCountRef.current = messages.length;
  }, [messages.length]);
  return {
    newSinceLockRef,
    newSinceLock,
    setNewSinceLock,
    scrollLockedAway,
    setScrollLockedAway,
    lockedAtCountRef,
    lockedAwayRef,
    messageCountRef,
  };
}

export interface ScrollLockActionsParams {
  lockedAtCountRef: RefObject<number>;
  lockedAwayRef: RefObject<boolean>;
  messageCountRef: RefObject<number>;
  newSinceLockRef: RefObject<number>;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  setNewSinceLock: (v: number) => void;
  setScrollLockedAway: (v: boolean) => void;
}

export function useScrollLockActions(params: ScrollLockActionsParams) {
  const {
    lockedAtCountRef,
    lockedAwayRef,
    messageCountRef,
    newSinceLockRef,
    scrollRef,
    setNewSinceLock,
    setScrollLockedAway,
  } = params;
  // The pill follows visible scroll geometry. The private manual-scroll flag
  // can remain set after reaching the tail or after a layout change (OpenTUI's
  // wheel handler sets it on every notch while the log overflows, even one that
  // lands on the last row). Exact, 0-row tolerance: native stickyScroll follows
  // exactly when scrollTop >= maxScrollTop, and a 2-row slack here counted a
  // reader one wheel notch up as "at the bottom", so soft scrolls pulled them back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters it reads are stable params (useRef / useState in useScrollLock)
  const isPinnedExactly = useCallback((): boolean => {
    const sb = scrollRef.current;
    if (!sb) return true;
    const vpH = (sb.viewport as unknown as { height?: number }).height ?? 0;
    return sb.scrollTop + vpH >= sb.scrollHeight;
  }, []);
  // Retire the jump-to-latest pill. Single writer for the three lock fields so
  // the ref mirror can never drift from the rendered state.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters it reads are stable params (useRef / useState in useScrollLock)
  const clearScrollLock = useCallback(() => {
    lockedAwayRef.current = false;
    lockedAtCountRef.current = messageCountRef.current;
    if (newSinceLockRef.current !== 0) {
      newSinceLockRef.current = 0;
      setNewSinceLock(0);
    }
    setScrollLockedAway(false);
  }, []);
  // Engage the lock. Single writer, mirroring clearScrollLock. The first call
  // after leaving the bottom sets the watermark; later calls are no-ops, so
  // repeated scroll attempts for the SAME content (32ms stream flushes, tool
  // events) can never inflate the pill.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters it reads are stable params (useRef / useState in useScrollLock)
  const engageScrollLock = useCallback(() => {
    if (!isScrollLockEnabled() || lockedAwayRef.current) return;
    lockedAwayRef.current = true;
    lockedAtCountRef.current = messageCountRef.current;
    setScrollLockedAway(true);
  }, []);
  // Soft scroll: respects scroll-lock. New content that arrives while the user
  // reads history does NOT move the viewport; it just increments the pill count.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters it reads are stable params (useRef / useState in useScrollLock)
  const scrollToBottom = useCallback(() => {
    if (isScrollLockEnabled() && !isPinnedExactly()) {
      engageScrollLock();
      const fresh = Math.max(0, messageCountRef.current - lockedAtCountRef.current);
      newSinceLockRef.current = fresh;
      setNewSinceLock(fresh);
      return;
    }
    // Pinned (or lock off): scroll, and if the user had manually scrolled back
    // to the bottom on their own, retire the jump-to-latest pill.
    if (lockedAwayRef.current || newSinceLockRef.current !== 0) clearScrollLock();
    try {
      scrollRef.current?.scrollTo(scrollRef.current?.scrollHeight ?? 99999);
    } catch {
      /* */
    }
  }, [isPinnedExactly, clearScrollLock, engageScrollLock]);
  // Hard scroll: re-arms native sticky and jumps to the latest line regardless
  // of manual-scroll state. Used by explicit user actions (new prompt submit,
  // jump-to-latest pill) that intend to return to the live tail.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters it reads are stable params (useRef / useState in useScrollLock)
  const scrollToBottomForced = useCallback(() => {
    const sb = scrollRef.current;
    if (sb) {
      try {
        (sb as unknown as { _hasManualScroll?: boolean })._hasManualScroll = false;
        sb.stickyScroll = true;
        sb.scrollTo(sb.scrollHeight ?? 99999);
      } catch {
        /* */
      }
    }
    clearScrollLock();
  }, [clearScrollLock]);
  // Streamed text grew. Never scrolls: while the user sits on the last row the
  // scrollbox's native stickyScroll follows the new rows. When the user has
  // scrolled away (geometry only, see isPinnedExactly), engage the lock and
  // refresh the jump-to-latest pill instead.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters it reads are stable params (useRef / useState in useScrollLock)
  const noteStreamGrowth = useCallback(() => {
    if (!isScrollLockEnabled() || isPinnedExactly()) return;
    engageScrollLock();
    const fresh = Math.max(0, messageCountRef.current - lockedAtCountRef.current);
    if (fresh !== newSinceLockRef.current) {
      newSinceLockRef.current = fresh;
      setNewSinceLock(fresh);
    }
  }, [isPinnedExactly, engageScrollLock]);
  return { isPinnedExactly, clearScrollLock, engageScrollLock, scrollToBottom, scrollToBottomForced, noteStreamGrowth };
}
