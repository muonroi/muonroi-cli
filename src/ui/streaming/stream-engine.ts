import { logger } from "../../utils/logger.js";
import { StreamCollector } from "./collector";
import { CommitPolicy } from "./commit-policy";

/** What the UI should render: committed text plus an optional live preview of the pending line. */
export interface StreamView {
  /** Released lines, each followed by `\n`; `finish()` appends the pending tail without one. */
  released: string;
  /** Tail of the unfinished line; empty while lines are still queued or when preview is off. */
  preview: string;
}

/** Cap on the preview so a single enormous line cannot grow the rendered tail unbounded. */
export const MAX_PREVIEW_BYTES = 8192;

interface QueuedLine {
  text: string;
  enqueuedAt: number;
}

/**
 * Codex-style stream engine. Completed lines enter a queue; a periodic tick
 * (driven by the UI) releases them at the pace chosen by the commit policy.
 * All time comes from `opts.now`.
 */
export class StreamEngine {
  private readonly collector = new StreamCollector();
  private policy = new CommitPolicy();
  private readonly now: () => number;
  private readonly previewEnabled: boolean;

  private queue: QueuedLine[] = [];
  private releasedText = "";
  /** Preview as of the last tick/finish/reset, i.e. what the UI was last told about. */
  private shownPreview = "";
  /** Set by finish(); cleared by reset(). */
  private finished = false;
  /** A line was released by push() since the last tick; the next tick reports a change. */
  private releasedSincePushTick = false;

  constructor(opts: { now: () => number; preview: boolean }) {
    this.now = opts.now;
    this.previewEnabled = opts.preview;
  }

  /**
   * Append a delta.
   *
   * When the queue was empty and the policy is smooth, the first newly
   * committed line is released at once: it was on screen as the preview, and
   * holding it in the queue until the next tick would blank it for a frame at
   * every line break. Further lines from the same delta queue as usual (one per
   * tick, batched on catch-up).
   *
   * After finish() the released tail has no newline, so a delta would be glued
   * onto it. The UI driver resets inside finish(); if a caller still pushes,
   * this logs and starts a new message instead.
   */
  push(delta: string): void {
    if (this.finished) {
      logger.warn("ui", "stream-engine push() after finish() without reset(); starting a new message", {
        deltaLength: delta.length,
      });
      this.reset();
    }
    const lines = this.collector.push(delta);
    if (lines.length === 0) return;
    let first = 0;
    if (this.queue.length === 0 && this.policy.mode === "smooth") {
      this.releasedText += `${lines[0]}\n`;
      this.releasedSincePushTick = true;
      first = 1;
    }
    const at = this.now();
    for (let i = first; i < lines.length; i++) this.queue.push({ text: lines[i]!, enqueuedAt: at });
  }

  /** Drain per the policy decision. Returns true when the view changed. */
  tick(): boolean {
    const now = this.now();
    const oldest = this.queue[0];
    const plan = this.policy.decide(
      { depth: this.queue.length, oldestAgeMs: oldest ? Math.max(0, now - oldest.enqueuedAt) : 0 },
      now,
    );

    let drained = 0;
    if (this.queue.length > 0) {
      const batch = plan.kind === "batch" ? this.queue.splice(0, this.queue.length) : this.queue.splice(0, 1);
      for (const line of batch) this.releasedText += `${line.text}\n`;
      drained = batch.length;
    }

    const preview = this.currentPreview();
    const changed = drained > 0 || this.releasedSincePushTick || preview !== this.shownPreview;
    this.shownPreview = preview;
    this.releasedSincePushTick = false;
    return changed;
  }

  /** Release the whole queue and the pending tail (no trailing newline for the tail). */
  finish(): void {
    this.finished = true;
    for (const line of this.queue) this.releasedText += `${line.text}\n`;
    this.queue = [];
    this.releasedText += this.collector.takePending();
    this.shownPreview = "";
    this.releasedSincePushTick = false;
  }

  view(): StreamView {
    return { released: this.releasedText, preview: this.currentPreview() };
  }

  /** True when a further tick would change nothing. */
  isIdle(): boolean {
    if (this.queue.length > 0 || this.releasedSincePushTick) return false;
    return !this.previewEnabled || this.currentPreview() === this.shownPreview;
  }

  /**
   * Everything received so far in arrival order, CRLF normalised to LF. A
   * trailing lone `\r` (half of a CRLF split across deltas) is left out, as
   * finish() does, so fullText() before and after finish() agree.
   */
  fullText(): string {
    let out = this.releasedText;
    for (const line of this.queue) out += `${line.text}\n`;
    return out + pendingWithoutLoneCr(this.collector.pending());
  }

  reset(): void {
    this.collector.reset();
    this.policy = new CommitPolicy();
    this.queue = [];
    this.releasedText = "";
    this.shownPreview = "";
    this.finished = false;
    this.releasedSincePushTick = false;
  }

  private currentPreview(): string {
    if (!this.previewEnabled || this.queue.length > 0) return "";
    const pending = pendingWithoutLoneCr(this.collector.pending());
    if (pending.length <= MAX_PREVIEW_BYTES) return pending;
    let start = pending.length - MAX_PREVIEW_BYTES;
    // Never start on the low half of a surrogate pair (it would render as U+FFFD).
    const code = pending.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return pending.slice(start);
  }
}

/** Drop one trailing `\r`: until its `\n` arrives it is half of a CRLF, not content. */
function pendingWithoutLoneCr(pending: string): string {
  return pending.endsWith("\r") ? pending.slice(0, -1) : pending;
}

/** Live preview of the unfinished line; disabled only by `MUONROI_STREAM_PREVIEW=0`. */
export function streamPreviewEnabled(): boolean {
  return process.env.MUONROI_STREAM_PREVIEW !== "0";
}

/** Smooth line-gated streaming; disabled only by `MUONROI_STREAM_SMOOTH=0`. */
export function streamSmoothEnabled(): boolean {
  return process.env.MUONROI_STREAM_SMOOTH !== "0";
}
