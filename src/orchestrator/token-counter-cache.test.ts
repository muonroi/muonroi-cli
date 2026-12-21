import { encode, setMergeCacheSize } from "gpt-tokenizer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateMessageTokens } from "./compaction-trigger.js";
import { __forceFallbackForTests, countTokens, isTokenizerReady, setProviderHint } from "./token-counter.js";

vi.mock("gpt-tokenizer", () => ({
  encode: vi.fn((text: string) => Array.from(text, () => 1)),
  setMergeCacheSize: vi.fn(),
}));

describe("long-session token estimates", () => {
  afterEach(() => {
    __forceFallbackForTests(false);
    setProviderHint(null);
    vi.mocked(encode).mockClear();
  });

  it("avoids per-piece merge cache churn and reuses counts across equivalent message copies", () => {
    expect(setMergeCacheSize).toHaveBeenCalledWith(0);
    const part = { type: "reasoning" as const, text: "", providerOptions: { fixture: { signature: "opaque" } } };
    const message = { role: "assistant" as const, content: [part] };
    const first = estimateMessageTokens(message);
    expect(estimateMessageTokens(structuredClone(message))).toBe(first);
    expect(encode).toHaveBeenCalledTimes(1);
    part.providerOptions.fixture.signature += "!";
    expect(estimateMessageTokens(message)).toBe(first + 1);
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it("applies provider and fallback changes after a cache hit", () => {
    const input = "provider correction for cached content";
    const base = countTokens(input);
    setProviderHint("deepseek");
    expect(countTokens(input)).toBe(Math.ceil(base * 1.05));
    __forceFallbackForTests(true);
    expect(countTokens(input)).toBe(Math.ceil(input.length / 4));
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it("forgets old counts after a bounded number of distinct inputs", () => {
    countTokens("old entry");
    for (let i = 0; i < 2048; i++) countTokens(`sample ${i}`);
    vi.mocked(encode).mockClear();
    countTokens("old entry");
    expect(encode).toHaveBeenCalledOnce();
  });

  it("never saves an encoder failure as a successful count", () => {
    const input = "transient encoder error";
    vi.mocked(encode).mockImplementationOnce(() => {
      throw new Error("fixture failed");
    });
    expect(countTokens(input)).toBe(Math.ceil(input.length / 4));
    expect(isTokenizerReady()).toBe(false);
    __forceFallbackForTests(false);
    expect(countTokens(input)).toBe(input.length);
    expect(encode).toHaveBeenCalledTimes(2);
  });
});
