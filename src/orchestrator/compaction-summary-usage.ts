/**
 * src/orchestrator/compaction-summary-usage.ts
 *
 * Account the tokens summary calls were billed: read a call's usage (cache fields through the
 * shared normalizer), add usages, and carry the spend of a FAILED attempt on its thrown error.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports the public names for its existing importers.
 */

import { normalizeCacheUsage } from "../usage/cache-usage.js";
import { isRecord } from "./compaction-transcript-text.js";

export interface CompactionUsage {
  promptTokens: number;
  completionTokens: number;
  /** Cache reads of the summary call(s); absent when the provider reported no cache field. */
  cacheReadTokens?: number;
  /** Cache writes of the summary call(s); absent when the provider reported none. */
  cacheWriteTokens?: number;
}

/**
 * Tokens a FAILED summarizer attempt was billed for, keyed by the thrown error.
 *
 * A rejected summary (see {@link CompactionSummaryRejectedError}) is a call that
 * RETURNED: the provider billed its full input and every output token it spent
 * reasoning. Session 4edc02516a92 shows that spend is the whole problem (15
 * empty summaries, each at its output cap), yet once rejection became a throw
 * the caller recorded nothing — cost became invisible exactly where it leaks.
 * The caller reads this to attribute the waste in usage_events.
 */
const billedUsageByError = new WeakMap<object, CompactionUsage>();

export function attachBilledCompactionUsage(err: unknown, usage: CompactionUsage): void {
  if (typeof err !== "object" || err === null) return;
  billedUsageByError.set(err, usage);
}

/** Tokens billed by the failed attempt(s) behind `err`; zero when none were (e.g. the provider threw first). */
export function getBilledCompactionUsage(err: unknown): CompactionUsage {
  if (typeof err !== "object" || err === null) return emptyUsage();
  return billedUsageByError.get(err) ?? emptyUsage();
}

/**
 * Read a summary call's usage. Cache fields go through the shared normalizer
 * (N1: this used to keep prompt/completion only, so every compaction row
 * recorded 0 cache for every provider). Per-step usage is preferred for cache
 * fields because the summed total drops raw provider fields.
 */
export function readUsage(result: {
  usage?: unknown;
  steps?: Array<{ usage?: unknown; providerMetadata?: unknown }>;
}): CompactionUsage {
  const usage = result.usage;
  if (!isRecord(usage)) return { promptTokens: 0, completionTokens: 0 };
  const prompt =
    typeof usage.inputTokens === "number"
      ? usage.inputTokens
      : typeof (usage as Record<string, unknown>).promptTokens === "number"
        ? (usage as { promptTokens: number }).promptTokens
        : 0;
  const completion =
    typeof usage.outputTokens === "number"
      ? usage.outputTokens
      : typeof (usage as Record<string, unknown>).completionTokens === "number"
        ? (usage as { completionTokens: number }).completionTokens
        : 0;
  const caches = result.steps?.length
    ? result.steps.map((s) => normalizeCacheUsage(s.usage, s.providerMetadata))
    : [normalizeCacheUsage(usage)];
  const out: CompactionUsage = { promptTokens: prompt, completionTokens: completion };
  const read = sumDefinedTokens(caches.map((c) => c.cacheReadTokens));
  const write = sumDefinedTokens(caches.map((c) => c.cacheWriteTokens));
  if (read !== undefined) out.cacheReadTokens = read;
  if (write !== undefined) out.cacheWriteTokens = write;
  return out;
}

/** Sum of the defined values; undefined when none is defined (unknown ≠ 0). */
function sumDefinedTokens(values: Array<number | undefined>): number | undefined {
  const present = values.filter((v): v is number => v !== undefined);
  return present.length > 0 ? present.reduce((a, b) => a + b, 0) : undefined;
}

export function emptyUsage(): CompactionUsage {
  return { promptTokens: 0, completionTokens: 0 };
}

export function addUsage(a: CompactionUsage, b: CompactionUsage): CompactionUsage {
  const out: CompactionUsage = {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
  };
  const read = sumDefinedTokens([a.cacheReadTokens, b.cacheReadTokens]);
  const write = sumDefinedTokens([a.cacheWriteTokens, b.cacheWriteTokens]);
  if (read !== undefined) out.cacheReadTokens = read;
  if (write !== undefined) out.cacheWriteTokens = write;
  return out;
}
