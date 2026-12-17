import type { ModelMessage } from "ai";
import { logger } from "../utils/logger.js";

export interface ConversationSnapshot {
  messages: ModelMessage[];
  seqs: Array<number | null>;
}

interface Entry {
  message: ModelMessage;
  seq: number | null;
}

/**
 * The agent conversation: every AI-SDK `ModelMessage` kept together with its SQLite seq
 * (`null` = not persisted / unknown) in ONE internal array, so the two can never drift apart.
 *
 * Message objects are stored by reference and never cloned; `indexOf` / `lastIndexOf` compare
 * with `===` because orchestrator code locates messages by identity.
 *
 * `view()` / `seqs()` return a frozen array built lazily and cached until the next mutation that
 * affects it. Consequences, pinned by tests:
 *  - read-only at runtime as well as by type (a `push` throws instead of silently desyncing);
 *  - a previously returned view is a stable snapshot (later mutations never change it);
 *  - repeated calls between mutations return the same array, so the per-model-step call is O(1);
 *    the O(n) rebuild is paid once per mutation, not once per read.
 */
export class ConversationState {
  private entries: Entry[] = [];
  private messagesView: ReadonlyArray<ModelMessage> | null = null;
  private seqsView: ReadonlyArray<number | null> | null = null;

  get length(): number {
    return this.entries.length;
  }

  view(): ReadonlyArray<ModelMessage> {
    if (this.messagesView === null) {
      this.messagesView = Object.freeze(this.entries.map((e) => e.message));
    }
    return this.messagesView;
  }

  seqs(): ReadonlyArray<number | null> {
    if (this.seqsView === null) {
      this.seqsView = Object.freeze(this.entries.map((e) => e.seq));
    }
    return this.seqsView;
  }

  /** Seq at `i`, or `null` when `i` is out of range or the message has no seq. */
  seqAt(i: number): number | null {
    return this.entries[i]?.seq ?? null;
  }

  /** Identity (`===`) lookup. */
  indexOf(m: ModelMessage): number {
    return this.entries.findIndex((e) => e.message === m);
  }

  /** Identity (`===`) lookup from the end. */
  lastIndexOf(m: ModelMessage): number {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i].message === m) return i;
    }
    return -1;
  }

  indexOfSeq(seq: number): number {
    return this.entries.findIndex((e) => e.seq === seq);
  }

  append(m: ModelMessage, seq?: number | null): void {
    this.entries.push({ message: m, seq: seq ?? null });
    this.invalidate(true, true, "append");
  }

  appendMany(ms: ModelMessage[], seqs?: Array<number | null>): void {
    if (seqs !== undefined && seqs.length !== ms.length) {
      throw new Error(`ConversationState.appendMany: ${ms.length} messages but ${seqs.length} seqs`);
    }
    for (let i = 0; i < ms.length; i++) {
      this.entries.push({ message: ms[i], seq: seqs?.[i] ?? null });
    }
    this.invalidate(true, true, "appendMany");
  }

  insertAt(i: number, m: ModelMessage, seq?: number | null): void {
    if (!Number.isInteger(i) || i < 0 || i > this.entries.length) {
      throw new RangeError(`ConversationState.insertAt: index ${i} out of range 0..${this.entries.length}`);
    }
    this.entries.splice(i, 0, { message: m, seq: seq ?? null });
    this.invalidate(true, true, "insertAt");
  }

  removeAt(i: number): void {
    this.assertIndex(i, "removeAt");
    this.entries.splice(i, 1);
    this.invalidate(true, true, "removeAt");
  }

  /** Replaces the message at `i`. An `undefined` seq keeps the old one; `null` clears it. */
  replaceAt(i: number, m: ModelMessage, seq?: number | null): void {
    this.assertIndex(i, "replaceAt");
    const entry = this.entries[i];
    this.entries[i] = { message: m, seq: seq === undefined ? entry.seq : seq };
    this.invalidate(true, seq !== undefined, "replaceAt");
  }

  setSeqAt(i: number, seq: number | null): void {
    this.assertIndex(i, "setSeqAt");
    this.entries[i].seq = seq;
    this.invalidate(false, true, "setSeqAt");
  }

  /** Replaces the whole state. Throws (leaving the state untouched) when the lengths differ. */
  restore(messages: ModelMessage[], seqs: Array<number | null>): void {
    if (messages.length !== seqs.length) {
      throw new Error(`ConversationState.restore: ${messages.length} messages but ${seqs.length} seqs`);
    }
    this.entries = messages.map((message, i) => ({ message, seq: seqs[i] ?? null }));
    this.invalidate(true, true, "restore");
  }

  /** Replaces the whole state; seqs default to all `null`. */
  replaceAll(messages: ModelMessage[], seqs?: Array<number | null>): void {
    this.restore(messages, seqs ?? messages.map(() => null));
  }

  /**
   * Replaces the whole state with `messages`, where `messages[k]` inherits the seq of the CURRENT
   * entry `sourceIndices[k]` (an out-of-range index, e.g. -1 for a synthesized message, gives `null`).
   */
  rebuild(messages: ModelMessage[], sourceIndices: number[]): void {
    if (messages.length !== sourceIndices.length) {
      throw new Error(
        `ConversationState.rebuild: ${messages.length} messages but ${sourceIndices.length} source indices`,
      );
    }
    const old = this.entries;
    this.entries = messages.map((message, k) => ({ message, seq: old[sourceIndices[k]]?.seq ?? null }));
    this.invalidate(true, true, "rebuild");
  }

  clear(): void {
    this.entries = [];
    this.invalidate(true, true, "clear");
  }

  /** Copies the arrays, NOT the message objects. */
  snapshot(): ConversationSnapshot {
    return {
      messages: this.entries.map((e) => e.message),
      seqs: this.entries.map((e) => e.seq),
    };
  }

  restoreSnapshot(s: ConversationSnapshot): void {
    this.restore(s.messages, s.seqs);
  }

  private assertIndex(i: number, op: string): void {
    if (!Number.isInteger(i) || i < 0 || i >= this.entries.length) {
      throw new RangeError(`ConversationState.${op}: index ${i} out of range 0..${this.entries.length - 1}`);
    }
  }

  private invalidate(messages: boolean, seqs: boolean, op: string): void {
    if (messages) this.messagesView = null;
    if (seqs) this.seqsView = null;
    this.assertAligned(op);
  }

  /**
   * Invariant, run after every mutation (each one ends in `invalidate`): a view
   * still cached after the mutation must match the entries. A mutation that forgot
   * to invalidate would otherwise hand out a stale view whose indexes no longer
   * line up with the seqs. O(1): it compares LENGTHS only, so a stale view of the
   * same length (e.g. a replaced message that kept its old cached view) is not caught.
   *
   * Under a test runner a drift throws, so a buggy mutator fails its test. In the
   * shipped CLI it must not: the mutation has already landed (possibly after a DB
   * write, e.g. inside appendCompletedTurn), so it logs and drops both views; the
   * next read rebuilds them from the entries.
   */
  private assertAligned(op: string): void {
    const n = this.entries.length;
    const messagesStale = this.messagesView !== null && this.messagesView.length !== n;
    const seqsStale = this.seqsView !== null && this.seqsView.length !== n;
    if (!messagesStale && !seqsStale) return;
    const detail = messagesStale
      ? `messages view has ${this.messagesView!.length} entries, expected ${n}`
      : `seqs view has ${this.seqsView!.length} entries, expected ${n}`;
    if (process.env.VITEST !== undefined || process.env.NODE_ENV === "test") {
      throw new Error(`ConversationState.${op}: ${detail}`);
    }
    logger.error("orchestrator", `ConversationState.${op}: view drifted from its entries; views rebuilt (${detail})`, {
      operation: op,
      messagesView: this.messagesView?.length ?? null,
      seqsView: this.seqsView?.length ?? null,
      entries: n,
    });
    this.messagesView = null;
    this.seqsView = null;
  }
}
