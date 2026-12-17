/**
 * Newline-gated stream collector. Accumulates text deltas and releases only
 * completed lines; the unfinished tail stays pending. Cost per push is
 * O(delta): the old pending text is never rescanned, only the new delta is
 * searched for a newline.
 */
export class StreamCollector {
  private pendingBuf = "";

  /** Append a delta; return newly completed lines (no `\n`, trailing `\r` removed). */
  push(delta: string): string[] {
    if (delta === "") return [];
    const lastNl = delta.lastIndexOf("\n");
    if (lastNl === -1) {
      this.pendingBuf += delta;
      return [];
    }
    const completed = this.pendingBuf + delta.slice(0, lastNl);
    this.pendingBuf = delta.slice(lastNl + 1);
    return completed.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  }

  /** The unfinished (no newline yet) text. */
  pending(): string {
    return this.pendingBuf;
  }

  /** Return the pending text (one trailing lone `\r` removed) and clear it. */
  takePending(): string {
    const out = this.pendingBuf.endsWith("\r") ? this.pendingBuf.slice(0, -1) : this.pendingBuf;
    this.pendingBuf = "";
    return out;
  }

  reset(): void {
    this.pendingBuf = "";
  }
}
