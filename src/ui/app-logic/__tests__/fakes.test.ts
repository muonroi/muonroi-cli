import { describe, expect, it } from "vitest";
import { fakeAgent, keyEvent, stateCell } from "./fakes.js";

describe("app-logic shared fakes", () => {
  it("stateCell applies values and updaters like a useState setter", () => {
    const c = stateCell(1);
    c.set(5);
    c.set((p) => p + 1);
    expect(c.value).toBe(6);
    expect(c.ref.current).toBe(6);
    expect(c.set).toHaveBeenCalledTimes(2);
  });

  it("keyEvent carries modifiers and spied propagation controls", () => {
    const k = keyEvent("g", { ctrl: true });
    expect(k.name).toBe("g");
    expect(k.ctrl).toBe(true);
    expect(k.sequence).toBe("g");
    k.preventDefault();
    expect(k.preventDefault).toHaveBeenCalledOnce();
  });

  it("fakeAgent streams the given chunks", async () => {
    const agent = fakeAgent(["a", "b"]);
    const seen: string[] = [];
    for await (const c of agent.processMessage()) seen.push(c);
    expect(seen).toEqual(["a", "b"]);
  });
});
