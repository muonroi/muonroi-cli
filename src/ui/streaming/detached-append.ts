import { createSmoothStream, type SmoothStream } from "./use-smooth-stream";
import { streamPreviewEnabled, streamSmoothEnabled } from "./stream-engine";

export interface DetachedAppender {
  /** Feed a (already noise-stripped) content delta. */
  push(delta: string): void;
  /** Write everything received, exactly once, and end the segment; the next push starts a new one. */
  finish(): void;
  /** Stop the timer; nothing is written afterwards. */
  dispose(): void;
}

/**
 * Smooth release for the detached /ideal and /council output loops, which
 * write into the last assistant message of the transcript (no live stream view).
 *
 * `setLast(text)` receives the whole segment so far (`released + preview`) and
 * must replace the segment's previous text. `final` is true for the write
 * issued by `finish()`: the segment is over and the next write starts a fresh one.
 * With MUONROI_STREAM_SMOOTH=0 every push writes at once.
 */
export function makeDetachedAppender(opts: {
  setLast: (text: string, final?: boolean) => void;
  now?: () => number;
  smooth?: boolean;
  preview?: boolean;
}): DetachedAppender {
  const smooth = opts.smooth ?? streamSmoothEnabled();
  let disposed = false;

  if (!smooth) {
    let acc = "";
    return {
      push(delta) {
        if (disposed || delta === "") return;
        acc += delta;
        opts.setLast(acc);
      },
      finish() {
        if (disposed || acc === "") return;
        const text = acc;
        acc = "";
        opts.setLast(text, true);
      },
      dispose() {
        disposed = true;
        acc = "";
      },
    };
  }

  const stream: SmoothStream = createSmoothStream({
    onView: (view) => {
      if (!disposed) opts.setLast(view.released + view.preview);
    },
    now: opts.now ?? (() => performance.now()),
    preview: opts.preview ?? streamPreviewEnabled(),
  });
  return {
    push(delta) {
      if (!disposed) stream.push(delta);
    },
    finish() {
      if (disposed) return;
      const text = stream.finish();
      if (text !== "") opts.setLast(text, true);
    },
    dispose() {
      disposed = true;
      stream.dispose();
    },
  };
}

/**
 * The part of `text` not yet in the transcript, given that `written` is what
 * the previous write of this segment produced. Normally `text` extends
 * `written`; when it does not (the preview of the unfinished line shrank or was
 * sliced from the end past MAX_PREVIEW_BYTES) only the common prefix counts as
 * written, so nothing already shown is repeated in full.
 */
function unwrittenSuffix(written: string, text: string): string {
  if (written === "") return text;
  if (text.startsWith(written)) return text.slice(written.length);
  let k = 0;
  const max = Math.min(written.length, text.length);
  while (k < max && written.charCodeAt(k) === text.charCodeAt(k)) k++;
  return text.slice(k);
}

/**
 * Pure transcript update for one `setLast` write. `written` is what the
 * previous write of this segment put into the transcript (empty for the first).
 *
 * - tail is an assistant entry ending with `written`: replace that tail with `text`
 *   (anything before it, e.g. earlier output of the same entry, is kept);
 * - tail is an assistant entry without it (foreign text was appended since):
 *   append only the not-yet-written suffix, never duplicate;
 * - otherwise (no assistant tail, or an `isForeign` entry such as a heartbeat):
 *   start a new assistant entry holding only the not-yet-written suffix, because
 *   the earlier part is already in an earlier entry. This matches the old
 *   append-only updater.
 *
 * The suffix path assumes `text` extends `written` (true for released lines). It is
 * approximate only for an unfinished line longer than MAX_PREVIEW_BYTES or a
 * preview that shrank, combined with foreign text after the tail: then a stale
 * piece of that one preview can remain next to its final text.
 */
export function applyDetachedTail<T extends { type: string; content?: string }>(
  prev: T[],
  written: string,
  text: string,
  build: (content: string) => T,
  isForeign?: (entry: T) => boolean,
): T[] {
  const last = prev[prev.length - 1];
  if (!last || last.type !== "assistant" || isForeign?.(last)) {
    const suffix = unwrittenSuffix(written, text);
    return suffix === "" ? prev : [...prev, build(suffix)];
  }
  const content = last.content ?? "";
  if (written !== "" && content.endsWith(written)) {
    return [...prev.slice(0, -1), { ...last, content: content.slice(0, content.length - written.length) + text }];
  }
  const suffix = unwrittenSuffix(written, text);
  return suffix === "" ? prev : [...prev.slice(0, -1), { ...last, content: content + suffix }];
}

/**
 * `makeDetachedAppender` bound to a transcript: each write goes through
 * `applyDetachedTail` via `update` (a React `setMessages`). One per loop.
 * `afterWrite` runs after every `update` (the TUI passes noteStreamGrowth so the
 * jump-to-latest pill appears when the reader has scrolled away).
 */
export function makeTranscriptAppender<T extends { type: string; content?: string }>(opts: {
  update: (fn: (prev: T[]) => T[]) => void;
  afterWrite?: () => void;
  build: (content: string) => T;
  isForeign?: (entry: T) => boolean;
  now?: () => number;
  smooth?: boolean;
  preview?: boolean;
}): DetachedAppender {
  let written = "";
  return makeDetachedAppender({
    now: opts.now,
    smooth: opts.smooth,
    preview: opts.preview,
    setLast: (text, final) => {
      const prevWritten = written;
      written = final ? "" : text;
      if (final && text === prevWritten) return;
      opts.update((prev) => applyDetachedTail(prev, prevWritten, text, opts.build, opts.isForeign));
      opts.afterWrite?.();
    },
  });
}
