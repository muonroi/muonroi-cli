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
 * Pure transcript update for one `setLast` write. `written` is what the
 * previous write of this segment put at the end of the last assistant entry.
 *
 * - tail is an assistant entry ending with `written`: replace that tail with `text`
 *   (anything before it, e.g. earlier output of the same entry, is kept);
 * - tail is an assistant entry without it (foreign text was appended since):
 *   append only the not-yet-written suffix, never duplicate;
 * - otherwise (no assistant tail, or a `isForeign` entry such as a heartbeat):
 *   start a new assistant entry holding `text`.
 */
export function applyDetachedTail<T extends { type: string; content?: string }>(
  prev: T[],
  written: string,
  text: string,
  build: (content: string) => T,
  isForeign?: (entry: T) => boolean,
): T[] {
  const last = prev[prev.length - 1];
  if (!last || last.type !== "assistant" || isForeign?.(last)) return [...prev, build(text)];
  const content = last.content ?? "";
  if (written !== "" && content.endsWith(written)) {
    return [...prev.slice(0, -1), { ...last, content: content.slice(0, content.length - written.length) + text }];
  }
  const suffix = written !== "" && text.startsWith(written) ? text.slice(written.length) : text;
  return [...prev.slice(0, -1), { ...last, content: content + suffix }];
}
