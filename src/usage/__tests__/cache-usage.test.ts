/**
 * Provider-agnostic cache-usage normalization.
 *
 * Field names are taken from the vendor docs listed in
 * research_notes/Compaction repos và cache 2026-12-16/provider-cache-affinity.md
 * and from the installed AI SDK provider packages:
 *   - @ai-sdk/openai 3.0.54: chat `usage.prompt_tokens_details.cached_tokens`
 *     (index.mjs:79), responses `usage.input_tokens_details.cached_tokens`
 *     (index.mjs:2696); both pass the raw usage through as `usage.raw`.
 *   - @ai-sdk/openai-compatible 2.0.42: fills `cacheRead` with 0 when the
 *     nested field is absent (index.mjs:68) and keeps unknown TOP-LEVEL usage
 *     keys (`z.looseObject`, index.mjs:903) in `usage.raw`.
 *   - @ai-sdk/anthropic 3.0.72: `providerMetadata.anthropic.cacheCreationInputTokens`
 *     (index.mjs:3810), raw `cache_read_input_tokens` / `cache_creation_input_tokens`.
 */
import { describe, expect, it } from "vitest";
import { normalizeCacheUsage } from "../cache-usage.js";

/** The pre-normalizer stream-path extractor (tool-utils getUsage, before this change). */
function legacyStreamCache(event: Record<string, unknown>): { read?: number; write?: number } {
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  const u = (event.usage ?? {}) as Record<string, unknown>;
  const details = u.inputTokenDetails as Record<string, unknown> | undefined;
  const raw = u.raw as Record<string, unknown> | undefined;
  const pm = event.providerMetadata as Record<string, Record<string, unknown>> | undefined;
  return {
    read:
      num(u.cachedInputTokens) ??
      num(details?.cacheReadTokens) ??
      num(pm?.deepseek?.promptCacheHitTokens) ??
      num(pm?.openai?.cachedPromptTokens) ??
      num(raw?.prompt_cache_hit_tokens),
    write: num(details?.cacheWriteTokens) ?? num(raw?.cache_creation_input_tokens),
  };
}

describe("normalizeCacheUsage — one case per provider shape", () => {
  it("OpenAI Responses usage: reads input_tokens_details.cached_tokens and cache_write_tokens", () => {
    // GPT-5.6+ writes: usage.input_tokens_details.cache_write_tokens (research file, [O]).
    const r = normalizeCacheUsage({
      inputTokens: 10_000,
      cachedInputTokens: 6_000,
      inputTokenDetails: { noCacheTokens: 4_000, cacheReadTokens: 6_000, cacheWriteTokens: undefined },
      raw: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 3_000 } },
    });
    expect(r).toEqual({ cacheReadTokens: 6_000, cacheWriteTokens: 3_000, source: "usage.cachedInputTokens" });
  });

  it("OpenAI chat completions: raw prompt_tokens_details.cached_tokens", () => {
    const r = normalizeCacheUsage({ inputTokens: 5_000, raw: { prompt_tokens_details: { cached_tokens: 4_096 } } });
    expect(r).toEqual({ cacheReadTokens: 4_096, source: "usage.raw.prompt_tokens_details.cached_tokens" });
  });

  it("Anthropic: standard fields plus providerMetadata.anthropic.cacheCreationInputTokens", () => {
    const r = normalizeCacheUsage(
      {
        inputTokens: 12_000,
        cachedInputTokens: 9_000,
        inputTokenDetails: { noCacheTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 2_000 },
        raw: { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 2_000 },
      },
      { anthropic: { cacheCreationInputTokens: 2_000 } },
    );
    expect(r).toEqual({ cacheReadTokens: 9_000, cacheWriteTokens: 2_000, source: "usage.cachedInputTokens" });
  });

  it("Anthropic raw-only (batch shape): cache_read_input_tokens / cache_creation_input_tokens", () => {
    const r = normalizeCacheUsage({ raw: { cache_read_input_tokens: 800, cache_creation_input_tokens: 200 } });
    expect(r).toEqual({
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      source: "usage.raw.cache_read_input_tokens",
    });
  });

  it("DeepSeek: a synthetic standard 0 no longer hides prompt_cache_hit_tokens (N3)", () => {
    // openai-compatible sets cachedInputTokens=0 when prompt_tokens_details is absent.
    const r = normalizeCacheUsage({
      inputTokens: 1_000,
      cachedInputTokens: 0,
      inputTokenDetails: { cacheReadTokens: 0 },
      raw: { prompt_tokens: 1_000, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 },
    });
    expect(r).toEqual({ cacheReadTokens: 700, source: "usage.raw.prompt_cache_hit_tokens" });
  });

  it("DeepSeek miss: every candidate 0 → read 0 (not undefined), source the first present field", () => {
    const r = normalizeCacheUsage({
      inputTokens: 1_000,
      cachedInputTokens: 0,
      raw: { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1_000 },
    });
    expect(r).toEqual({ cacheReadTokens: 0, source: "usage.cachedInputTokens" });
  });

  it("StepFun: top-level raw usage.cached_tokens (N2)", () => {
    const r = normalizeCacheUsage({ inputTokens: 2_000, cachedInputTokens: 0, raw: { cached_tokens: 1_536 } });
    expect(r).toEqual({ cacheReadTokens: 1_536, source: "usage.raw.cached_tokens" });
  });

  it("providerMetadata fields are read under ANY provider key (no provider ids in the normalizer)", () => {
    const r = normalizeCacheUsage(
      { inputTokens: 1_000 },
      { someNewProvider: { promptCacheHitTokens: 640, cacheCreationInputTokens: 120 } },
    );
    expect(r).toEqual({
      cacheReadTokens: 640,
      cacheWriteTokens: 120,
      source: "providerMetadata.*.promptCacheHitTokens",
    });
  });

  it("none: no cache field anywhere", () => {
    expect(normalizeCacheUsage({ inputTokens: 100, outputTokens: 5 })).toEqual({ source: "none" });
    expect(normalizeCacheUsage(undefined)).toEqual({ source: "none" });
    expect(normalizeCacheUsage("junk", 42)).toEqual({ source: "none" });
  });

  it("ignores non-finite numbers", () => {
    expect(normalizeCacheUsage({ cachedInputTokens: Number.NaN })).toEqual({ source: "none" });
  });
});

describe("normalizeCacheUsage — golden equality with the old extractor where one source existed", () => {
  const singleSource: Array<[string, Record<string, unknown>]> = [
    ["standard cachedInputTokens", { usage: { inputTokens: 1000, cachedInputTokens: 900 } }],
    ["inputTokenDetails only", { usage: { inputTokens: 1000, inputTokenDetails: { cacheReadTokens: 512 } } }],
    [
      "deepseek providerMetadata",
      { usage: { inputTokens: 1000 }, providerMetadata: { deepseek: { promptCacheHitTokens: 700 } } },
    ],
    [
      "openai providerMetadata",
      { usage: { inputTokens: 1000 }, providerMetadata: { openai: { cachedPromptTokens: 256 } } },
    ],
    ["raw prompt_cache_hit_tokens", { usage: { inputTokens: 1000, raw: { prompt_cache_hit_tokens: 700 } } }],
    ["write via inputTokenDetails", { usage: { inputTokens: 1000, inputTokenDetails: { cacheWriteTokens: 300 } } }],
    ["write via raw", { usage: { inputTokens: 1000, raw: { cache_creation_input_tokens: 300 } } }],
    ["nothing", { usage: { inputTokens: 1000 } }],
  ];
  for (const [name, event] of singleSource) {
    it(name, () => {
      const old = legacyStreamCache(event);
      const now = normalizeCacheUsage(event.usage, event.providerMetadata);
      expect(now.cacheReadTokens).toBe(old.read);
      expect(now.cacheWriteTokens).toBe(old.write);
    });
  }
});
