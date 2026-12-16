import { afterEach, describe, expect, it, vi } from "vitest";
import { CacheBreakTracker, detectCacheBreak, isCacheBreakDetectorEnabled } from "../cache-break.js";

const M = "model-a";
const prev = (inputTokens: number, over: Partial<{ model: string; justCompacted: boolean }> = {}) => ({
  inputTokens,
  model: M,
  justCompacted: false,
  ...over,
});

describe("detectCacheBreak", () => {
  it("first call (no prev) is never a break", () => {
    expect(detectCacheBreak(undefined, { inputTokens: 50_000, cacheReadTokens: 0, model: M })).toEqual({
      broken: false,
      missedTokens: 0,
    });
  });

  it("model switch is not a break (a new model has its own cache)", () => {
    expect(detectCacheBreak(prev(50_000), { inputTokens: 51_000, cacheReadTokens: 0, model: "model-b" })).toEqual({
      broken: false,
      missedTokens: 0,
    });
  });

  it("right after a deliberate compaction is not a break", () => {
    expect(
      detectCacheBreak(prev(50_000, { justCompacted: true }), { inputTokens: 20_000, cacheReadTokens: 0, model: M }),
    ).toEqual({ broken: false, missedTokens: 0 });
  });

  it("small context (< 2000 tokens missed) is not a break", () => {
    expect(detectCacheBreak(prev(1_999), { inputTokens: 2_100, cacheReadTokens: 0, model: M })).toEqual({
      broken: false,
      missedTokens: 0,
    });
  });

  it("a read at/above 5% of the previous input is not a break", () => {
    expect(detectCacheBreak(prev(100_000), { inputTokens: 101_000, cacheReadTokens: 5_000, model: M })).toEqual({
      broken: false,
      missedTokens: 0,
    });
  });

  it("true break: same model, read < 5% of prev input, ≥ 2000 missed", () => {
    expect(detectCacheBreak(prev(100_000), { inputTokens: 101_000, cacheReadTokens: 4_999, model: M })).toEqual({
      broken: true,
      missedTokens: 95_001,
    });
  });
});

describe("CacheBreakTracker", () => {
  it("tracks per scope and silences exactly one call after noteCompaction", () => {
    const t = new CacheBreakTracker();
    expect(t.observe("s1", { inputTokens: 40_000, cacheReadTokens: 0, model: M })?.broken).toBe(false);
    // Another scope does not see s1's prefix.
    expect(t.observe("s2", { inputTokens: 40_000, cacheReadTokens: 0, model: M })?.broken).toBe(false);
    t.noteCompaction("s1");
    expect(t.observe("s1", { inputTokens: 10_000, cacheReadTokens: 0, model: M })?.broken).toBe(false);
    // Silenced once only.
    expect(t.observe("s1", { inputTokens: 12_000, cacheReadTokens: 0, model: M })).toEqual({
      broken: true,
      missedTokens: 10_000,
      prevInputTokens: 10_000,
    });
  });

  it("skips detection when the provider reported no cache field, but still records the call", () => {
    const t = new CacheBreakTracker();
    t.observe("s", { inputTokens: 40_000, cacheReadTokens: 30_000, model: M });
    expect(t.observe("s", { inputTokens: 41_000, cacheReadTokens: undefined, model: M })).toBeNull();
    expect(t.observe("s", { inputTokens: 42_000, cacheReadTokens: 0, model: M })?.missedTokens).toBe(41_000);
  });
});

describe("isCacheBreakDetectorEnabled", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("on by default, off with MUONROI_CACHE_BREAK_DETECTOR=0", () => {
    expect(isCacheBreakDetectorEnabled()).toBe(true);
    vi.stubEnv("MUONROI_CACHE_BREAK_DETECTOR", "0");
    expect(isCacheBreakDetectorEnabled()).toBe(false);
    vi.stubEnv("MUONROI_CACHE_BREAK_DETECTOR", "1");
    expect(isCacheBreakDetectorEnabled()).toBe(true);
  });
});
