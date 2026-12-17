import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import { ConversationState } from "../conversation-state.js";

const u = (text: string): ModelMessage => ({ role: "user", content: text });
const a = (text: string): ModelMessage => ({ role: "assistant", content: text });

describe("ConversationState", () => {
  it("append keeps messages and seqs aligned; omitted seq is null", () => {
    const s = new ConversationState();
    const m1 = u("1");
    const m2 = a("2");
    s.append(m1, 10);
    s.append(m2);
    expect(s.length).toBe(2);
    expect(s.view()).toEqual([m1, m2]);
    expect(s.seqs()).toEqual([10, null]);
    expect(s.seqAt(0)).toBe(10);
    expect(s.seqAt(1)).toBeNull();
  });

  it("appendMany aligns; omitted seqs default to all null; mismatch throws", () => {
    const s = new ConversationState();
    s.appendMany([u("1"), a("2")], [1, 2]);
    s.appendMany([u("3")]);
    expect(s.seqs()).toEqual([1, 2, null]);
    expect(() => s.appendMany([u("x"), u("y")], [1])).toThrow();
    expect(s.length).toBe(3);
  });

  it("stores the same reference and finds it by identity", () => {
    const s = new ConversationState();
    const m = u("same");
    const twin = u("same");
    s.append(twin, 1);
    s.append(m, 2);
    s.append(m, 3);
    expect(s.view()[1]).toBe(m);
    expect(s.indexOf(m)).toBe(1);
    expect(s.lastIndexOf(m)).toBe(2);
    expect(s.indexOf(twin)).toBe(0);
    expect(s.indexOf(u("same"))).toBe(-1);
    expect(s.lastIndexOf(u("same"))).toBe(-1);
  });

  it("indexOfSeq finds the first matching seq or -1", () => {
    const s = new ConversationState();
    s.appendMany([u("1"), u("2"), u("3")], [5, null, 7]);
    expect(s.indexOfSeq(7)).toBe(2);
    expect(s.indexOfSeq(5)).toBe(0);
    expect(s.indexOfSeq(99)).toBe(-1);
  });

  it("insertAt and removeAt shift messages and seqs together", () => {
    const s = new ConversationState();
    const [m0, m1, m2, m3] = [u("0"), u("1"), u("2"), u("3")];
    s.appendMany([m1, m3], [1, 3]);
    s.insertAt(1, m2, 2);
    expect(s.view()).toEqual([m1, m2, m3]);
    expect(s.seqs()).toEqual([1, 2, 3]);
    s.insertAt(0, m0);
    expect(s.seqs()).toEqual([null, 1, 2, 3]);
    s.removeAt(2);
    expect(s.view()[0]).toBe(m0);
    expect(s.view()[1]).toBe(m1);
    expect(s.view()[2]).toBe(m3);
    expect(s.seqs()).toEqual([null, 1, 3]);
  });

  it("replaceAt keeps the old seq when seq is undefined, overrides when given, null clears", () => {
    const s = new ConversationState();
    s.appendMany([u("1"), u("2"), u("3")], [1, 2, 3]);
    const r1 = u("r1");
    const r2 = u("r2");
    const r3 = u("r3");
    s.replaceAt(0, r1);
    s.replaceAt(1, r2, 20);
    s.replaceAt(2, r3, null);
    expect(s.view()[0]).toBe(r1);
    expect(s.view()[1]).toBe(r2);
    expect(s.view()[2]).toBe(r3);
    expect(s.seqs()).toEqual([1, 20, null]);
  });

  it("setSeqAt changes only the seq", () => {
    const s = new ConversationState();
    const m = u("1");
    s.append(m);
    s.setSeqAt(0, 42);
    expect(s.seqAt(0)).toBe(42);
    expect(s.view()[0]).toBe(m);
  });

  it("restore replaces contents and throws on length mismatch without mutating", () => {
    const s = new ConversationState();
    s.append(u("keep"), 1);
    const ms = [u("a"), u("b")];
    s.restore(ms, [7, null]);
    expect(s.view()).toEqual(ms);
    expect(s.view()[0]).toBe(ms[0]);
    expect(s.seqs()).toEqual([7, null]);
    expect(() => s.restore([u("x")], [1, 2])).toThrow();
    expect(s.length).toBe(2);
  });

  it("replaceAll defaults seqs to all null", () => {
    const s = new ConversationState();
    s.append(u("old"), 1);
    s.replaceAll([u("a"), u("b")]);
    expect(s.seqs()).toEqual([null, null]);
    s.replaceAll([u("c")], [9]);
    expect(s.seqs()).toEqual([9]);
    expect(() => s.replaceAll([u("c")], [])).toThrow();
  });

  it("rebuild maps seqs through sourceIndices; out of range gives null", () => {
    const s = new ConversationState();
    s.appendMany([u("a"), u("b"), u("c")], [10, 20, 30]);
    const summary = a("summary");
    const c = s.view()[2];
    s.rebuild([summary, c, u("new"), u("neg")], [-1, 2, 99, -5]);
    expect(s.view()[0]).toBe(summary);
    expect(s.view()[1]).toBe(c);
    expect(s.seqs()).toEqual([null, 30, null, null]);
    expect(() => s.rebuild([u("x")], [])).toThrow();
  });

  it("rebuild can reorder and duplicate source indices", () => {
    const s = new ConversationState();
    s.appendMany([u("a"), u("b")], [1, 2]);
    s.rebuild([u("b'"), u("a'"), u("a''")], [1, 0, 0]);
    expect(s.seqs()).toEqual([2, 1, 1]);
  });

  it("clear empties both", () => {
    const s = new ConversationState();
    s.append(u("1"), 1);
    s.clear();
    expect(s.length).toBe(0);
    expect(s.view()).toEqual([]);
    expect(s.seqs()).toEqual([]);
  });

  it("snapshot copies the arrays, keeps the same message objects", () => {
    const s = new ConversationState();
    const m1 = u("1");
    s.append(m1, 1);
    const snap = s.snapshot();
    s.append(u("2"), 2);
    s.setSeqAt(0, 99);
    s.replaceAt(0, u("changed"));
    expect(snap.messages).toHaveLength(1);
    expect(snap.messages[0]).toBe(m1);
    expect(snap.seqs).toEqual([1]);
    snap.messages.push(u("tamper"));
    snap.seqs.push(5);
    expect(s.length).toBe(2);
  });

  it("restoreSnapshot round-trips and does not alias the snapshot", () => {
    const s = new ConversationState();
    const m1 = u("1");
    const m2 = a("2");
    s.appendMany([m1, m2], [1, null]);
    const snap = s.snapshot();
    s.clear();
    s.append(u("other"), 5);
    s.restoreSnapshot(snap);
    expect(s.view()[0]).toBe(m1);
    expect(s.view()[1]).toBe(m2);
    expect(s.seqs()).toEqual([1, null]);
    s.append(u("3"), 3);
    expect(snap.messages).toHaveLength(2);
    expect(snap.seqs).toEqual([1, null]);
  });

  describe("view()", () => {
    it("is read-only by type", () => {
      const s = new ConversationState();
      const v = s.view();
      const typeOnly = () => {
        // @ts-expect-error ReadonlyArray has no push
        v.push(u("x"));
        // @ts-expect-error index signature is readonly
        v[0] = u("x");
      };
      expect(typeof typeOnly).toBe("function"); // never invoked; checked by tsc
    });

    it("returns a frozen array at runtime", () => {
      const s = new ConversationState();
      s.append(u("1"));
      const v = s.view();
      expect(Object.isFrozen(v)).toBe(true);
      expect(() => (v as ModelMessage[]).push(u("x"))).toThrow(TypeError);
      expect(s.length).toBe(1);
    });

    it("is a stable snapshot: later mutations do not change a previously returned view", () => {
      const s = new ConversationState();
      const m1 = u("1");
      s.append(m1);
      const before = s.view();
      s.append(u("2"));
      s.removeAt(0);
      expect(before).toHaveLength(1);
      expect(before[0]).toBe(m1);
      expect(s.view()).not.toBe(before);
      expect(s.view()).toHaveLength(1);
    });

    it("reuses the same array between mutations (O(1) per model step)", () => {
      const s = new ConversationState();
      s.append(u("1"));
      expect(s.view()).toBe(s.view());
      const v = s.view();
      s.setSeqAt(0, 5); // seq-only change does not invalidate the messages view
      expect(s.view()).toBe(v);
      s.append(u("2"));
      expect(s.view()).not.toBe(v);
    });
  });

  it("seqs() is read-only and a stable snapshot", () => {
    const s = new ConversationState();
    s.append(u("1"), 1);
    const q = s.seqs();
    expect(Object.isFrozen(q)).toBe(true);
    s.append(u("2"), 2);
    expect(q).toEqual([1]);
  });

  it("index arguments out of range throw; seqAt out of range is null", () => {
    const s = new ConversationState();
    s.append(u("1"));
    expect(() => s.removeAt(1)).toThrow(RangeError);
    expect(() => s.removeAt(-1)).toThrow(RangeError);
    expect(() => s.replaceAt(1, u("x"))).toThrow(RangeError);
    expect(() => s.setSeqAt(3, 1)).toThrow(RangeError);
    expect(() => s.insertAt(2, u("x"))).toThrow(RangeError);
    expect(() => s.insertAt(1, u("x"))).not.toThrow();
    expect(s.seqAt(10)).toBeNull();
  });

  describe("alignment invariant (assertAligned after every mutation)", () => {
    /** A cached view one entry short: what a mutation that forgot to invalidate would leave behind. */
    function withStaleMessagesView(): ConversationState {
      const s = new ConversationState();
      s.appendMany([u("1"), a("2")], [1, 2]);
      (s as unknown as { messagesView: ReadonlyArray<ModelMessage> }).messagesView = Object.freeze([u("1")]);
      return s;
    }

    it("under a test runner: throws, naming the operation and both lengths", () => {
      const s = withStaleMessagesView();
      // setSeqAt keeps the messages view cached, so the stale one survives the mutation.
      expect(() => s.setSeqAt(0, 7)).toThrow(/setSeqAt: messages view has 1 entries, expected 2/);
    });

    it("outside a test runner: logs the drift and heals the views instead of throwing", () => {
      // Simulate the shipped CLI: neither VITEST nor NODE_ENV=test is set.
      const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
      delete process.env.VITEST;
      delete process.env.NODE_ENV;
      const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
      try {
        const s = withStaleMessagesView();
        expect(() => s.setSeqAt(0, 7)).not.toThrow();
        expect(logged).toHaveBeenCalledWith(
          "orchestrator",
          expect.stringContaining("view drifted from its entries"),
          expect.objectContaining({ operation: "setSeqAt", messagesView: 1, seqsView: null, entries: 2 }),
        );
        // Healed: both views are rebuilt from the entries on the next read.
        expect(s.view()).toHaveLength(2);
        expect(s.seqs()).toEqual([7, 2]);
      } finally {
        logged.mockRestore();
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("holds across every public mutation", () => {
      const s = new ConversationState();
      const m = u("m");
      s.append(m, 1);
      s.view();
      s.seqs();
      expect(() => {
        s.appendMany([a("a"), u("b")], [2, null]);
        s.insertAt(0, a("i"), null);
        s.replaceAt(1, u("r"));
        s.setSeqAt(1, 9);
        s.removeAt(0);
        s.rebuild([u("x"), u("y")], [0, 5]);
        s.restoreSnapshot(s.snapshot());
        s.replaceAll([u("z")]);
        s.clear();
      }).not.toThrow();
    });
  });
});
