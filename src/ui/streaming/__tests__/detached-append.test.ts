import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyDetachedTail, makeDetachedAppender, makeTranscriptAppender } from "../detached-append";
import { STREAM_TICK_MS } from "../use-smooth-stream";

type Entry = { type: string; content: string };
const build = (content: string): Entry => ({ type: "assistant", content });

function setup(opts: { smooth?: boolean; preview?: boolean } = {}) {
  const writes: { text: string; final: boolean }[] = [];
  const appender = makeDetachedAppender({
    setLast: (text, final = false) => writes.push({ text, final }),
    now: () => Date.now(),
    smooth: opts.smooth ?? true,
    preview: opts.preview ?? true,
  });
  return { appender, writes };
}

describe("makeDetachedAppender", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("writes pushed text in order, released lines first", () => {
    const { appender, writes } = setup();
    appender.push("one\ntwo\nthree\n");
    expect(writes).toEqual([]); // nothing until a tick
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(writes.at(-1)?.text).toBe("one\ntwo\n");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(writes.at(-1)?.text).toBe("one\ntwo\nthree\n");
    for (let i = 1; i < writes.length; i++) {
      expect(writes[i]!.text.startsWith(writes[i - 1]!.text)).toBe(true);
    }
    expect(writes.every((w) => !w.final)).toBe(true);
  });

  it("includes the preview of the unfinished line", () => {
    const { appender, writes } = setup();
    appender.push("done line\npart");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(writes.at(-1)?.text).toBe("done line\npart");
  });

  it("finish() writes exactly the concatenation once, marked final", () => {
    const { appender, writes } = setup();
    appender.push("a\nb");
    appender.push("c\nd\ne");
    appender.finish();
    expect(writes).toEqual([{ text: "a\nbc\nd\ne", final: true }]);
    vi.advanceTimersByTime(STREAM_TICK_MS * 5);
    expect(writes).toHaveLength(1); // timer is stopped
  });

  it("finish() with nothing pushed writes nothing", () => {
    const { appender, writes } = setup();
    appender.finish();
    expect(writes).toEqual([]);
  });

  it("starts a new segment after finish()", () => {
    const { appender, writes } = setup();
    appender.push("x\n");
    appender.finish();
    appender.push("y\n");
    appender.finish();
    expect(writes.map((w) => w.text)).toEqual(["x\n", "y\n"]);
  });

  it("dispose() stops further writes", () => {
    const { appender, writes } = setup();
    appender.push("1\n2\n3\n");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    const count = writes.length;
    appender.dispose();
    vi.advanceTimersByTime(STREAM_TICK_MS * 10);
    appender.push("late\n");
    vi.advanceTimersByTime(STREAM_TICK_MS * 10);
    appender.finish();
    expect(writes).toHaveLength(count);
  });

  it("with smoothing off every push writes the full text immediately", () => {
    const { appender, writes } = setup({ smooth: false });
    appender.push("a");
    appender.push("b\nc");
    expect(writes.map((w) => w.text)).toEqual(["a", "ab\nc"]);
    appender.finish();
    expect(writes.at(-1)).toEqual({ text: "ab\nc", final: true });
    vi.advanceTimersByTime(STREAM_TICK_MS * 5);
    expect(writes).toHaveLength(3);
  });

  it("MUONROI_STREAM_SMOOTH=0 selects the immediate path", () => {
    const prev = process.env.MUONROI_STREAM_SMOOTH;
    process.env.MUONROI_STREAM_SMOOTH = "0";
    try {
      const writes: string[] = [];
      const appender = makeDetachedAppender({ setLast: (t) => writes.push(t) });
      appender.push("hello");
      expect(writes).toEqual(["hello"]);
      appender.dispose();
    } finally {
      if (prev === undefined) delete process.env.MUONROI_STREAM_SMOOTH;
      else process.env.MUONROI_STREAM_SMOOTH = prev;
    }
  });
});

describe("applyDetachedTail", () => {
  it("creates an assistant entry when the tail is not assistant", () => {
    const next = applyDetachedTail([{ type: "user", content: "hi" }], "", "out", build);
    expect(next).toEqual([
      { type: "user", content: "hi" },
      { type: "assistant", content: "out" },
    ]);
  });

  it("keeps earlier content of the last assistant entry and replaces only its own tail", () => {
    const prev = [{ type: "assistant", content: "before\nfirst" }];
    const next = applyDetachedTail(prev, "first", "first\nsecond", build);
    expect(next).toEqual([{ type: "assistant", content: "before\nfirst\nsecond" }]);
  });

  it("appends to an assistant tail on the first write", () => {
    const next = applyDetachedTail([{ type: "assistant", content: "pre " }], "", "text", build);
    expect(next).toEqual([{ type: "assistant", content: "pre text" }]);
  });

  it("does not duplicate when foreign text broke the tail match", () => {
    const prev = [{ type: "assistant", content: "A\nfirst\n  notice" }];
    const next = applyDetachedTail(prev, "first\n", "first\nsecond\n", build);
    expect(next).toEqual([{ type: "assistant", content: "A\nfirst\n  noticesecond\n" }]);
  });

  it("a non-assistant tail with earlier text written gets only the unwritten suffix", () => {
    const prev: Entry[] = [
      { type: "assistant", content: "pre W1" },
      { type: "user", content: "tg msg" },
    ];
    const next = applyDetachedTail(prev, "W1", "W1 W2", build);
    expect(next).toEqual([...prev, { type: "assistant", content: " W2" }]);
  });

  it("a heartbeat tail with earlier text written gets only the unwritten suffix", () => {
    const prev: Entry[] = [
      { type: "assistant", content: "pre W1" },
      { type: "assistant", content: "⏳ Council working... elapsed 4s" },
    ];
    const next = applyDetachedTail(prev, "W1", "W1 W2", build, (e) => e.content.startsWith("⏳"));
    expect(next).toEqual([...prev, { type: "assistant", content: " W2" }]);
  });

  it("adds nothing when the new-entry branch has nothing unwritten", () => {
    const prev: Entry[] = [{ type: "user", content: "u" }];
    expect(applyDetachedTail(prev, "W1", "W1", build)).toBe(prev);
  });

  it("a shrunk preview does not repeat already written text in full", () => {
    const prev: Entry[] = [
      { type: "assistant", content: "A\npart" },
      { type: "user", content: "u" },
    ];
    const next = applyDetachedTail(prev, "A\npart", "A\nB\n", build);
    expect(next.at(-1)).toEqual({ type: "assistant", content: "B\n" });
  });

  it("starts a new entry instead of writing into a foreign assistant entry", () => {
    const prev = [{ type: "assistant", content: "⏳ Council working... elapsed 4s" }];
    const next = applyDetachedTail(prev, "", "text", build, (e) => e.content.startsWith("⏳"));
    expect(next).toHaveLength(2);
    expect(next[1]).toEqual({ type: "assistant", content: "text" });
  });
});

// The old detached-loop updater: append each delta to the last assistant entry, else a new entry.
function oldAppend(prev: Entry[], delta: string): Entry[] {
  const last = prev[prev.length - 1];
  if (last?.type === "assistant") return [...prev.slice(0, -1), { ...last, content: last.content + delta }];
  return [...prev, build(delta)];
}

describe("makeTranscriptAppender with smoothing off (kill-switch parity)", () => {
  function run(deltas: (string | { foreign: Entry })[], start: Entry[]) {
    let state = start;
    let expected = start;
    const appender = makeTranscriptAppender<Entry>({
      update: (fn) => {
        state = fn(state);
      },
      build,
      smooth: false,
    });
    for (const d of deltas) {
      if (typeof d === "string") {
        appender.push(d);
        expected = oldAppend(expected, d);
      } else {
        state = [...state, d.foreign];
        expected = [...expected, d.foreign];
      }
    }
    appender.finish();
    appender.dispose();
    return { state, expected };
  }

  it("matches the old updater for plain deltas after existing assistant content", () => {
    const { state, expected } = run(["a", "b\nc", "d"], [{ type: "assistant", content: "pre " }]);
    expect(state).toEqual(expected);
  });

  it("matches the old updater when the tail is a user entry", () => {
    const { state, expected } = run(["x", "y"], [{ type: "user", content: "u" }]);
    expect(state).toEqual(expected);
  });

  it("matches the old updater when a foreign entry lands mid-segment", () => {
    const { state, expected } = run(
      ["W1", { foreign: { type: "user", content: "tg msg" } }, " W2", " W3"],
      [{ type: "assistant", content: "pre " }],
    );
    expect(state).toEqual(expected);
    expect(state.map((e) => e.content)).toEqual(["pre W1", "tg msg", " W2 W3"]);
  });
});

describe("makeTranscriptAppender afterWrite", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // The detached /ideal and /council loops pass noteStreamGrowth here so the
  // jump-to-latest pill appears when the user has scrolled away mid-output.
  it("runs after every transcript update, in order, on the smooth path", () => {
    const calls: string[] = [];
    let state: Entry[] = [];
    const appender = makeTranscriptAppender<Entry>({
      update: (fn) => {
        state = fn(state);
        calls.push(`update:${state.map((e) => e.content).join("|")}`);
      },
      afterWrite: () => calls.push("afterWrite"),
      build,
      now: () => Date.now(),
      smooth: true,
      preview: false,
    });
    appender.push("one\ntwo\n");
    vi.advanceTimersByTime(STREAM_TICK_MS * 4);
    appender.finish();
    appender.dispose();
    expect(calls.length).toBeGreaterThan(0);
    for (let i = 0; i < calls.length; i += 2) {
      expect(calls[i]).toMatch(/^update:/);
      expect(calls[i + 1]).toBe("afterWrite");
    }
    expect(state.map((e) => e.content)).toEqual(["one\ntwo\n"]);
  });

  it("runs after every write with smoothing off, and not for a skipped final write", () => {
    let updates = 0;
    let after = 0;
    const appender = makeTranscriptAppender<Entry>({
      update: () => {
        updates++;
      },
      afterWrite: () => {
        after++;
      },
      build,
      smooth: false,
    });
    appender.push("a");
    appender.push("b");
    appender.finish(); // same text as the last write: no update, no afterWrite
    expect(updates).toBe(2);
    expect(after).toBe(2);
  });
});
