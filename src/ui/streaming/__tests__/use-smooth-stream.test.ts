import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamView } from "../stream-engine";
import { createSmoothStream, STREAM_TICK_MS } from "../use-smooth-stream";

function setup(preview = true) {
  const views: StreamView[] = [];
  const stream = createSmoothStream({ onView: (v) => views.push(v), now: () => Date.now(), preview });
  return { stream, views };
}

describe("createSmoothStream (driver behind useSmoothStream)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("ticks every 16 ms", () => {
    expect(STREAM_TICK_MS).toBe(16);
  });

  it("pushes produce onView calls in line order", () => {
    const { stream, views } = setup();
    stream.push("first\nsecond\nthird\nfourth\n");
    expect(views).toEqual([]); // onView fires only on a tick
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views.at(-1)?.released).toBe("first\nsecond\n"); // first released at push, second on tick
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views.at(-1)?.released).toBe("first\nsecond\nthird\n");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views.at(-1)?.released).toBe("first\nsecond\nthird\nfourth\n");
    // Every view extends the previous one: released text only ever grows at its end.
    for (let i = 1; i < views.length; i++) {
      expect(views[i]!.released.startsWith(views[i - 1]!.released)).toBe(true);
    }
  });

  it("stops the timer once idle and restarts it on the next push", () => {
    const { stream, views } = setup();
    stream.push("a\n");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    stream.push("b\n");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views.at(-1)?.released).toBe("a\nb\n");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows the unfinished line as a preview on the next tick", () => {
    const { stream, views } = setup();
    stream.push("typing");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views.at(-1)).toEqual({ released: "", preview: "typing" });
  });

  it("starts no timer for a newline-free push when preview is off", () => {
    const { stream, views } = setup(false);
    stream.push("typing");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(STREAM_TICK_MS * 4);
    expect(views).toEqual([]);
  });

  it("flush during backlog saves everything once", () => {
    const { stream } = setup();
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    for (const line of lines) stream.push(`${line}\n`);
    expect(vi.getTimerCount()).toBe(1);
    const saved = stream.finish();
    expect(saved).toBe(`${lines.join("\n")}\n`);
    for (const line of lines) expect(saved.split(line).length - 1).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finish includes the unterminated tail and starts the next message clean", () => {
    const { stream, views } = setup();
    stream.push("one\ntw");
    stream.push("o");
    expect(stream.finish()).toBe("one\ntwo");
    // The engine was reset by finish(): the next message does not glue onto "two".
    stream.push("next\n");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(views.at(-1)?.released).toBe("next\n");
    expect(stream.finish()).toBe("next\n");
  });

  it("reset() mid-stream leaves no timer running", () => {
    const { stream, views } = setup();
    stream.push("a\nb\nc\nd\n");
    vi.advanceTimersByTime(STREAM_TICK_MS);
    expect(vi.getTimerCount()).toBe(1);
    const seen = views.length;
    stream.reset();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(STREAM_TICK_MS * 10);
    expect(views).toHaveLength(seen);
    expect(stream.finish()).toBe("");
  });

  it("dispose() clears the timer", () => {
    const { stream } = setup();
    stream.push("a\nb\n");
    stream.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores empty deltas", () => {
    const { stream } = setup();
    stream.push("");
    expect(vi.getTimerCount()).toBe(0);
  });
});
