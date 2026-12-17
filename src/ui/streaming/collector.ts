/**
 * Newline-gated stream collector. Accumulates text deltas and releases only
 * completed lines; the unfinished tail stays pending. Cost per push is
 * O(delta) because only the pending tail plus the new delta is scanned.
 */
export class StreamCollector {
  private pendingBuf = "";

  /** Append a delta; return newly completed lines (no `\n`, trailing `\r` removed). */
  push(delta: string): string[] {
    if (delta === "") return [];
    const text = this.pendingBuf + delta;
    const lastNl = text.lastIndexOf("\n");
    if (lastNl === -1) {
      this.pendingBuf = text;
      return [];
    }
    this.pendingBuf = text.slice(lastNl + 1);
    return text
      .slice(0, lastNl)
      .split("\n")
      .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  }

  /** The unfinished (no newline yet) text. */
  pending(): string {
    return this.pendingBuf;
  }

  /** Return the pending text and clear it. */
  takePending(): string {
    const out = this.pendingBuf;
    this.pendingBuf = "";
    return out;
  }

  reset(): void {
    this.pendingBuf = "";
  }
}
