import { describe, expect, it, vi } from "vitest";
import {
  type ContextStats,
  createContextStatsReader,
  estimateInFlightTokens,
  withInFlightTokens,
} from "./context-stats.js";

function stats(contextWindow: number, usedTokens: number): ContextStats {
  return {
    contextWindow,
    usedTokens,
    remainingTokens: contextWindow - usedTokens,
    ratioUsed: usedTokens / contextWindow,
    ratioRemaining: (contextWindow - usedTokens) / contextWindow,
  };
}

function makeAgent(used = 1000) {
  return { getContextStats: vi.fn((cw: number) => stats(cw, used)) };
}

describe("createContextStatsReader", () => {
  it("does not recompute history stats on a stream-only update", () => {
    const read = createContextStatsReader();
    const agent = makeAgent();
    const messages = [{ type: "user" }];
    read(agent, 10_000, [messages, "agent"], "");
    for (let i = 1; i <= 60; i++) read(agent, 10_000, [messages, "agent"], "x".repeat(i * 10));
    expect(agent.getContextStats).toHaveBeenCalledTimes(1);
    // History is computed without the in-flight text.
    expect(agent.getContextStats).toHaveBeenCalledWith(10_000);
  });

  it("recomputes when messages, mode, agent or window change", () => {
    const read = createContextStatsReader();
    const agent = makeAgent();
    const m1 = [{ type: "user" }];
    read(agent, 10_000, [m1, "agent"], "");
    read(agent, 10_000, [[...m1, { type: "assistant" }], "agent"], "");
    read(agent, 10_000, [m1, "plan"], "");
    read(agent, 20_000, [m1, "plan"], "");
    const other = makeAgent();
    read(other, 20_000, [m1, "plan"], "");
    expect(agent.getContextStats).toHaveBeenCalledTimes(4);
    expect(other.getContextStats).toHaveBeenCalledTimes(1);
  });

  it("adds the streaming text estimate to the history stats", () => {
    const read = createContextStatsReader();
    const s = read(makeAgent(1000), 10_000, [], "y".repeat(400));
    expect(s).toEqual(stats(10_000, 1100));
  });

  it("returns null without a context window", () => {
    const read = createContextStatsReader();
    const agent = makeAgent();
    expect(read(agent, undefined, [], "abc")).toBeNull();
    expect(agent.getContextStats).not.toHaveBeenCalled();
  });
});

describe("withInFlightTokens", () => {
  it("clamps to the window", () => {
    expect(withInFlightTokens(stats(100, 90), "z".repeat(400))).toEqual(stats(100, 100));
  });

  it("estimates about four chars per token", () => {
    expect(estimateInFlightTokens("")).toBe(0);
    expect(estimateInFlightTokens("abcde")).toBe(2);
  });
});
