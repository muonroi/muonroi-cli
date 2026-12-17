import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyDetachedTail, makeDetachedAppender } from "../detached-append";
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

  it("starts a new entry instead of writing into a foreign assistant entry", () => {
    const prev = [{ type: "assistant", content: "⏳ Council working... elapsed 4s" }];
    const next = applyDetachedTail(prev, "", "text", build, (e) => e.content.startsWith("⏳"));
    expect(next).toHaveLength(2);
    expect(next[1]).toEqual({ type: "assistant", content: "text" });
  });
});
