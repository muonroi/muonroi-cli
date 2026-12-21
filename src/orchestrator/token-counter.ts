/**
 * Token counting backed by gpt-tokenizer (o200k_base / cl100k_base BPE) with a
 * chars/4 fallback.
 *
 * The tokenizer is a proxy: not every provider uses these encodings, but for
 * compaction-trigger decisions it is much closer to ground truth than chars/4
 * (which underestimates code by ~25–35% and overestimates prose by ~15–20%).
 *
 * If the import fails for any reason (bundler quirk, runtime issue), we
 * silently fall back so compaction never crashes on a token estimate.
 */

import { createHash } from "node:crypto";
import { encode as encodeCl100k, setMergeCacheSize } from "gpt-tokenizer";

// Replaying session 4603f902403c on Bun spent up to 8.7s per pass churning
// the encoder's 100k-entry merge cache on high-entropy reasoning metadata.
setMergeCacheSize(0);
const MAX_CACHED_COUNTS = 2048;
const baseCounts = new Map<string, number>();

let useFallback = false;
let providerHint: string | null = null;

/**
 * Per-provider correction factors applied on top of cl100k_base BPE counts.
 * cl100k_base is 0% for OpenAI GPT-3.5/4 and a close proxy for tiktoken-family
 * tokenizers. For providers with mildly different vocabularies, a small
 * multiplier compensates for systematic under/over-count.
 *
 * Empirical baselines (English + code; CJK varies more):
 *   deepseek: ~+5%  (similar tiktoken family, slightly larger vocab)
 *
 * Keep this map small and conservative — multipliers > 1.15 indicate the
 * provider really needs its own tokenizer, not a fudge factor.
 */
const PROVIDER_MULTIPLIER: Record<string, number> = {
  deepseek: 1.05,
};

function multiplierFor(provider: string | null): number {
  if (!provider) return 1;
  return PROVIDER_MULTIPLIER[provider] ?? 1;
}

/**
 * Tell the tokenizer which provider is in use. Set once at orchestrator init
 * (or whenever the active provider changes). Defaults to no correction if
 * the provider is unknown.
 */
export function setProviderHint(provider: string | null | undefined): void {
  providerHint = provider ?? null;
}

export function getProviderHint(): string | null {
  return providerHint;
}

function fallbackCharCount(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * gpt-tokenizer's BPE is quadratic on a run of one repeated character: 80k spaces took 8.7 s and
 * 80k dashes 7.7 s on the main thread (measured 2026-12-19), while 320k chars of real source took
 * 40 ms. Runs at least RUN_UNIT long are counted from the measured tokens of one RUN_UNIT block of
 * that character, scaled by length; everything else still goes through the BPE unchanged.
 */
const RUN_UNIT = 256;
const LONG_RUN = new RegExp(`(.)\\1{${RUN_UNIT - 1},}`, "gsu");
const unitTokens = new Map<string, number>();

function runTokens(ch: string, length: number): number {
  let perUnit = unitTokens.get(ch);
  if (perUnit === undefined) {
    perUnit = encodeCl100k(ch.repeat(RUN_UNIT)).length;
    unitTokens.set(ch, perUnit);
  }
  return Math.ceil((perUnit * length) / (RUN_UNIT * ch.length));
}

function bpeLength(text: string): number {
  let total = 0;
  let last = 0;
  for (const m of text.matchAll(LONG_RUN)) {
    const at = m.index ?? 0;
    if (at > last) total += encodeCl100k(text.slice(last, at)).length;
    total += runTokens(m[1]!, m[0].length);
    last = at + m[0].length;
  }
  if (last < text.length) total += encodeCl100k(last === 0 ? text : text.slice(last)).length;
  return total;
}

function cachedBpeLength(text: string): number {
  // Keep only digests and counts. A message can be cloned or mutated between
  // passes. Hash its actual UTF-16 code units, including unpaired surrogates.
  const key = createHash("sha256").update(text, "utf16le").digest("hex");
  const cached = baseCounts.get(key);
  if (cached !== undefined) return cached;
  const count = bpeLength(text);
  if (baseCounts.size >= MAX_CACHED_COUNTS) baseCounts.clear();
  baseCounts.set(key, count);
  return count;
}

/**
 * Best-effort token count for a single string.
 * Returns 0 for empty input. Falls back to chars/4 if the tokenizer throws.
 */
export function countTokens(text: string): number {
  if (!text) return 0;
  if (useFallback) return fallbackCharCount(text);
  try {
    const base = cachedBpeLength(text);
    const mult = multiplierFor(providerHint);
    return mult === 1 ? base : Math.ceil(base * mult);
  } catch (err) {
    // A token estimate must never crash compaction: switch to chars/4 for the rest of the process.
    useFallback = true;
    console.error(
      `[token-counter] tokenizer failed, falling back to chars/4: ${err instanceof Error ? err.message : String(err)}`,
    );
    return fallbackCharCount(text);
  }
}

/** For tests / diagnostics. */
export function isTokenizerReady(): boolean {
  return !useFallback;
}

/** For tests — force the fallback path. */
export function __forceFallbackForTests(value: boolean): void {
  useFallback = value;
}
