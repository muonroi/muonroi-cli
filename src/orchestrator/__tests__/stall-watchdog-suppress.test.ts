import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginBoundedWorkerWait, endBoundedWorkerWait, isInteractivePaused } from "../interactive-pause.js";
import { createStallWatchdog } from "../stall-watchdog.js";

describe("createStallWatchdog — interactive suppress", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does NOT fire while suppressed, then fires after suppression lifts", () => {
    let suppressed = true;
    const wd = createStallWatchdog(1000, undefined, undefined, () => suppressed);

    // Past the timeout, but suppressed → re-armed, not fired.
    vi.advanceTimersByTime(3000);
    expect(wd.fired()).toBe(false);
    expect(wd.signal.aborted).toBe(false);

    // Lift suppression; the next timeout window fires.
    suppressed = false;
    vi.advanceTimersByTime(1000);
    expect(wd.fired()).toBe(true);
    expect(wd.signal.aborted).toBe(true);
  });

  it("fires normally when no suppress gate is provided", () => {
    const wd = createStallWatchdog(1000);
    vi.advanceTimersByTime(1000);
    expect(wd.fired()).toBe(true);
  });

  it("pauses both watchdogs during a bounded worker reply wait", () => {
    const onProgressFire = vi.fn();
    const wd = createStallWatchdog(1000, undefined, { progressTimeoutMs: 1500, onProgressFire }, isInteractivePaused);
    beginBoundedWorkerWait();
    try {
      vi.advanceTimersByTime(3000);
      expect(wd.signal.aborted).toBe(false);
    } finally {
      endBoundedWorkerWait();
    }

    // Keep receiving non-progress events so only the progress watchdog can fire.
    for (let tick = 0; tick < 3; tick++) {
      wd.pet();
      vi.advanceTimersByTime(500);
    }
    expect(wd.signal.aborted).toBe(true);
    expect(onProgressFire).toHaveBeenCalledOnce();
  });

  it("pet() re-arms and the suppress gate still holds it open", () => {
    let suppressed = false;
    const wd = createStallWatchdog(1000, undefined, undefined, () => suppressed);
    vi.advanceTimersByTime(600);
    wd.pet(); // reset
    suppressed = true;
    vi.advanceTimersByTime(5000); // would have fired several times, but suppressed
    expect(wd.fired()).toBe(false);
  });
});
