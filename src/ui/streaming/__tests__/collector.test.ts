import { describe, expect, it } from "vitest";
import { StreamCollector } from "../collector";

describe("StreamCollector", () => {
  it("keeps a partial line pending", () => {
    const c = new StreamCollector();
    expect(c.push("ab")).toEqual([]);
    expect(c.pending()).toBe("ab");
  });

  it("completes a line when a newline arrives", () => {
    const c = new StreamCollector();
    c.push("ab");
    expect(c.push("c\nd")).toEqual(["abc"]);
    expect(c.pending()).toBe("d");
  });

  it("emits empty lines for consecutive newlines", () => {
    const c = new StreamCollector();
    expect(c.push("x\n\ny\n")).toEqual(["x", "", "y"]);
    expect(c.pending()).toBe("");
  });

  it("handles crlf split across deltas", () => {
    const c = new StreamCollector();
    expect(c.push("a\r")).toEqual([]);
    expect(c.push("\nb")).toEqual(["a"]);
    expect(c.pending()).toBe("b");
  });

  it("strips a trailing \\r from lines completed in one delta", () => {
    const c = new StreamCollector();
    expect(c.push("a\r\nb\r\n")).toEqual(["a", "b"]);
  });

  it("takePending returns the pending text and clears it", () => {
    const c = new StreamCollector();
    c.push("a\nb");
    expect(c.takePending()).toBe("b");
    expect(c.pending()).toBe("");
  });

  it("reset drops pending text", () => {
    const c = new StreamCollector();
    c.push("abc");
    c.reset();
    expect(c.pending()).toBe("");
    expect(c.push("d\n")).toEqual(["d"]);
  });

  it("returns no lines for an empty delta", () => {
    const c = new StreamCollector();
    expect(c.push("")).toEqual([]);
  });
});
