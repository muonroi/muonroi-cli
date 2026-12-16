/**
 * src/usage/cache-usage.ts
 *
 * Provider-agnostic prompt-cache usage normalization, shared by the stream
 * path (tool-utils getUsage), the batch path (batch-utils getBatchUsage) and
 * compaction (compaction readUsage).
 *
 * Rule: collect EVERY known candidate field, take the MAX of the present ones.
 * The old extractors picked the first non-nullish value with `??`, and
 * @ai-sdk/openai-compatible fills `cachedInputTokens: 0` whenever
 * `prompt_tokens_details` is absent (index.mjs:68), so a synthetic 0 hid every
 * provider-specific fallback (N3). With one present source the result is
 * identical to the old extractors.
 *
 * Provider differences live ONLY in the candidate lists below — no branching
 * on provider ids. Every field name is documented (research_notes/Compaction
 * repos và cache 2026-12-16/provider-cache-affinity.md) or read by an
 * installed AI SDK provider package:
 *   - AI SDK v6 standard usage: `cachedInputTokens`, `inputTokenDetails.{cacheReadTokens,cacheWriteTokens}`
 *     (ai/dist/index.mjs asLanguageModelUsage). `raw` is the provider's usage object.
 *   - OpenAI chat / xAI / Z.ai / DeepSeek: `prompt_tokens_details.cached_tokens`.
 *   - OpenAI Responses / xAI Responses: `input_tokens_details.cached_tokens`;
 *     GPT-5.6+ writes: `input_tokens_details.cache_write_tokens`.
 *   - DeepSeek: `prompt_cache_hit_tokens`.
 *   - StepFun: top-level `cached_tokens`.
 *   - Anthropic: `cache_read_input_tokens` / `cache_creation_input_tokens`;
 *     `providerMetadata.<provider>.cacheCreationInputTokens` (@ai-sdk/anthropic index.mjs:3810).
 *   - Legacy, kept for output parity with the previous extractor (not emitted
 *     by the installed packages): `providerMetadata.<provider>.promptCacheHitTokens`
 *     (DeepSeek), `providerMetadata.<provider>.cachedPromptTokens` (OpenAI).
 */

export interface NormalizedCacheUsage {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Field path that supplied the winning value (reads first, then writes), or "none". */
  source: string;
}

type Root = { usage: unknown; providerMetadata: unknown };
type Candidate = readonly [name: string, path: readonly string[]];

/**
 * Path segment matching EVERY key at that level. `providerMetadata` is keyed by
 * AI SDK provider id; the candidates below must not spell those ids (Zero
 * Hardcode Rule), and the field names alone (`promptCacheHitTokens`,
 * `cacheCreationInputTokens`, ...) are unambiguous, so the provider key is a wildcard.
 */
const ANY_KEY = "*";

/** Ordered: on a tie the earliest candidate names the source. */
const READ_CANDIDATES: readonly Candidate[] = [
  ["usage.cachedInputTokens", ["usage", "cachedInputTokens"]],
  ["usage.inputTokenDetails.cacheReadTokens", ["usage", "inputTokenDetails", "cacheReadTokens"]],
  ["providerMetadata.*.promptCacheHitTokens", ["providerMetadata", ANY_KEY, "promptCacheHitTokens"]],
  ["providerMetadata.*.cachedPromptTokens", ["providerMetadata", ANY_KEY, "cachedPromptTokens"]],
  ["usage.raw.prompt_cache_hit_tokens", ["usage", "raw", "prompt_cache_hit_tokens"]],
  ["usage.raw.prompt_tokens_details.cached_tokens", ["usage", "raw", "prompt_tokens_details", "cached_tokens"]],
  ["usage.raw.input_tokens_details.cached_tokens", ["usage", "raw", "input_tokens_details", "cached_tokens"]],
  ["usage.raw.cached_tokens", ["usage", "raw", "cached_tokens"]],
  ["usage.raw.cache_read_input_tokens", ["usage", "raw", "cache_read_input_tokens"]],
];

const WRITE_CANDIDATES: readonly Candidate[] = [
  ["usage.inputTokenDetails.cacheWriteTokens", ["usage", "inputTokenDetails", "cacheWriteTokens"]],
  ["providerMetadata.*.cacheCreationInputTokens", ["providerMetadata", ANY_KEY, "cacheCreationInputTokens"]],
  ["usage.raw.cache_creation_input_tokens", ["usage", "raw", "cache_creation_input_tokens"]],
  ["usage.raw.input_tokens_details.cache_write_tokens", ["usage", "raw", "input_tokens_details", "cache_write_tokens"]],
];

/** Max of the finite numbers at `path` under `node`; a wildcard segment fans out over every key. */
function readPath(node: unknown, path: readonly string[]): number | undefined {
  if (path.length === 0) return typeof node === "number" && Number.isFinite(node) ? node : undefined;
  if (!node || typeof node !== "object") return undefined;
  const [key, ...rest] = path as [string, ...string[]];
  const record = node as Record<string, unknown>;
  if (key !== ANY_KEY) return readPath(record[key], rest);
  let best: number | undefined;
  for (const child of Object.values(record)) {
    const v = readPath(child, rest);
    if (v !== undefined && (best === undefined || v > best)) best = v;
  }
  return best;
}

function maxOf(root: Root, candidates: readonly Candidate[]): { value?: number; source?: string } {
  let value: number | undefined;
  let source: string | undefined;
  for (const [name, path] of candidates) {
    const v = readPath(root, path);
    if (v === undefined) continue;
    if (value === undefined || v > value) {
      value = v;
      source = name;
    }
  }
  return { value, source };
}

/**
 * Normalize cache read/write tokens from an AI SDK usage object (or a raw
 * provider usage wrapped as `{ raw }`) plus the call's providerMetadata.
 */
export function normalizeCacheUsage(usage: unknown, providerMetadata?: unknown): NormalizedCacheUsage {
  const root: Root = { usage, providerMetadata };
  const read = maxOf(root, READ_CANDIDATES);
  const write = maxOf(root, WRITE_CANDIDATES);
  const out: NormalizedCacheUsage = { source: read.source ?? write.source ?? "none" };
  if (read.value !== undefined) out.cacheReadTokens = read.value;
  if (write.value !== undefined) out.cacheWriteTokens = write.value;
  return out;
}
