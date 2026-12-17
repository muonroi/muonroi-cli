/**
 * Adaptive commit chunking policy, ported from Codex
 * `codex-rs/tui/src/streaming/chunking.rs` (AdaptiveChunkingPolicy).
 *
 * Two gears: `smooth` drains one queued line per commit tick; `catchup`
 * drains the whole queue. Hysteresis avoids flapping: enter on higher
 * pressure, exit only after pressure stays low for EXIT_HOLD_MS, and after an
 * exit suppress re-entry for REENTER_CATCH_UP_HOLD_MS unless the backlog is
 * severe. All time comes from the caller's `nowMs`.
 */

export const ENTER_QUEUE_DEPTH_LINES = 8;
export const ENTER_OLDEST_AGE_MS = 120;
export const EXIT_QUEUE_DEPTH_LINES = 2;
export const EXIT_OLDEST_AGE_MS = 40;
export const EXIT_HOLD_MS = 250;
export const REENTER_CATCH_UP_HOLD_MS = 250;
export const SEVERE_QUEUE_DEPTH_LINES = 64;
export const SEVERE_OLDEST_AGE_MS = 300;

/** `single` drains one queued line; `batch` drains the whole queue. */
export type DrainPlan = { kind: "single" } | { kind: "batch" };

export interface QueueSnapshot {
  depth: number;
  oldestAgeMs: number;
}

type Mode = "smooth" | "catchup";

export class CommitPolicy {
  private _mode: Mode = "smooth";
  private belowExitSince: number | null = null;
  private lastExitAt: number | null = null;

  /** Mode after the most recent decision. */
  get mode(): Mode {
    return this._mode;
  }

  decide(s: QueueSnapshot, nowMs: number): DrainPlan {
    if (s.depth === 0) {
      if (this._mode === "catchup") this.lastExitAt = nowMs;
      this._mode = "smooth";
      this.belowExitSince = null;
      return { kind: "single" };
    }

    if (this._mode === "smooth") this.maybeEnter(s, nowMs);
    else this.maybeExit(s, nowMs);

    return this._mode === "catchup" ? { kind: "batch" } : { kind: "single" };
  }

  private maybeEnter(s: QueueSnapshot, nowMs: number): void {
    if (!shouldEnter(s)) return;
    if (this.reentryHoldActive(nowMs) && !isSevere(s)) return;
    this._mode = "catchup";
    this.belowExitSince = null;
    this.lastExitAt = null;
  }

  private maybeExit(s: QueueSnapshot, nowMs: number): void {
    if (!shouldExit(s)) {
      this.belowExitSince = null;
      return;
    }
    if (this.belowExitSince === null) {
      this.belowExitSince = nowMs;
      return;
    }
    if (Math.max(0, nowMs - this.belowExitSince) >= EXIT_HOLD_MS) {
      this._mode = "smooth";
      this.belowExitSince = null;
      this.lastExitAt = nowMs;
    }
  }

  private reentryHoldActive(nowMs: number): boolean {
    return this.lastExitAt !== null && Math.max(0, nowMs - this.lastExitAt) < REENTER_CATCH_UP_HOLD_MS;
  }
}

function shouldEnter(s: QueueSnapshot): boolean {
  return s.depth >= ENTER_QUEUE_DEPTH_LINES || s.oldestAgeMs >= ENTER_OLDEST_AGE_MS;
}

function shouldExit(s: QueueSnapshot): boolean {
  return s.depth <= EXIT_QUEUE_DEPTH_LINES && s.oldestAgeMs <= EXIT_OLDEST_AGE_MS;
}

function isSevere(s: QueueSnapshot): boolean {
  return s.depth >= SEVERE_QUEUE_DEPTH_LINES || s.oldestAgeMs >= SEVERE_OLDEST_AGE_MS;
}
