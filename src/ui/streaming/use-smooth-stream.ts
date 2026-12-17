import { useEffect, useRef } from "react";
import { StreamEngine, type StreamView, streamPreviewEnabled } from "./stream-engine";

/** Commit tick = renderer frame interval at targetFps 60. */
export const STREAM_TICK_MS = 16;

export interface SmoothStream {
  /** Feed a text delta; starts the tick timer when there is something to release. */
  push(delta: string): void;
  /** Stop the timer and return everything received (CRLF normalised); the next push starts a new message. */
  finish(): string;
  /** Drop everything and stop the timer. */
  reset(): void;
  /** Stop the timer (unmount). */
  dispose(): void;
}

/**
 * Timer + engine glue, free of React so it can be driven with fake timers.
 * One interval at most; it runs only while the engine is not idle.
 */
export function createSmoothStream(opts: {
  onView: (view: StreamView) => void;
  now: () => number;
  preview: boolean;
}): SmoothStream {
  const engine = new StreamEngine({ now: opts.now, preview: opts.preview });
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const tick = () => {
    if (engine.tick()) opts.onView(engine.view());
    if (engine.isIdle()) stopTimer();
  };

  return {
    push(delta) {
      if (delta === "") return;
      engine.push(delta);
      if (timer === null && !engine.isIdle()) timer = setInterval(tick, STREAM_TICK_MS);
    },
    finish() {
      stopTimer();
      engine.finish();
      const text = engine.fullText();
      // Reset at once so a later push starts a new message instead of being glued
      // onto the finished, unterminated tail (StreamEngine.push would log a
      // warning and reset in that case).
      engine.reset();
      return text;
    },
    reset() {
      stopTimer();
      engine.reset();
    },
    dispose() {
      stopTimer();
      engine.reset();
    },
  };
}

/**
 * React handle over `createSmoothStream`. The returned object is stable for the
 * component's lifetime; `onView` always calls the latest callback.
 */
export function useSmoothStream(opts: { onView: (view: StreamView) => void }): SmoothStream {
  const onViewRef = useRef(opts.onView);
  onViewRef.current = opts.onView;
  const streamRef = useRef<SmoothStream | null>(null);
  if (streamRef.current === null) {
    streamRef.current = createSmoothStream({
      onView: (view) => onViewRef.current(view),
      now: () => performance.now(),
      preview: streamPreviewEnabled(),
    });
  }
  useEffect(() => {
    const stream = streamRef.current;
    return () => stream?.dispose();
  }, []);
  return streamRef.current;
}
