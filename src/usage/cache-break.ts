/**
 * src/usage/cache-break.ts
 *
 * Always-on prompt-cache regression detector. A "break" is a call whose cache
 * read fell to almost nothing although the previous call on the same model
 * (same loop) had built a large prefix — the signature of the two breakers
 * fixed on this branch (OAuth session-id header, transient step annotations).
 *
 * Thresholds follow Claude Code's design (Claurst spec/06 l.1182-1228):
 * read < 5% of the previous input AND ≥ 2000 tokens missed. Model switches
 * and the first call after a deliberate compaction are expected misses.
 */

export const CACHE_BREAK_MAX_READ_FRACTION = 0.05;
export const CACHE_BREAK_MIN_MISSED_TOKENS = 2000;

export interface CacheBreakPrev {
  inputTokens: number;
  model: string;
  justCompacted: boolean;
}

export interface CacheBreakCur {
  inputTokens: number;
  cacheReadTokens: number;
  model: string;
}

export interface CacheBreakResult {
  broken: boolean;
  /** prev.inputTokens − cur.cacheReadTokens when broken, else 0. */
  missedTokens: number;
}

export function detectCacheBreak(prev: CacheBreakPrev | undefined, cur: CacheBreakCur): CacheBreakResult {
  if (!prev || prev.model !== cur.model || prev.justCompacted) return { broken: false, missedTokens: 0 };
  const missed = prev.inputTokens - cur.cacheReadTokens;
  const broken =
    cur.cacheReadTokens < CACHE_BREAK_MAX_READ_FRACTION * prev.inputTokens && missed >= CACHE_BREAK_MIN_MISSED_TOKENS;
  return broken ? { broken: true, missedTokens: missed } : { broken: false, missedTokens: 0 };
}

/** Kill switch: MUONROI_CACHE_BREAK_DETECTOR=0 disables break logging (normalization is unaffected). */
export function isCacheBreakDetectorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MUONROI_CACHE_BREAK_DETECTOR !== "0";
}

/**
 * Per-loop state: one previous call per scope (session id, or a fixed key for
 * a session-less worker), so a helper session interleaved in the same process
 * never compares against another conversation's prefix.
 *
 * Arming. A reported cache read of 0 does not prove a miss: the installed SDKs
 * fill 0 whenever the provider sends no cache field
 * (@ai-sdk/openai-compatible index.mjs:68; @ai-sdk/openai index.mjs:79 chat,
 * :2696 Responses), so a 0 also comes from models that never cache. Detection
 * is therefore armed for a (scope, model) only when
 *   - the caller says the model caches (`cachePriced`: the catalog prices
 *     cached input), which arms it from the very first call — a breaker that
 *     defeats caching from call 1 is still caught; or
 *   - a cache read > 0 has been observed for that model in the scope
 *     (models the catalog does not price).
 */
export class CacheBreakTracker {
  private readonly prevByScope = new Map<string, CacheBreakPrev>();
  private readonly armedByRead = new Set<string>();

  /**
   * Record a call and judge it against the previous one in `scope`. Returns
   * null when the call is not judged: no cache field reported at all, or
   * detection is not armed for this model (see class doc).
   */
  observe(
    scope: string,
    cur: { inputTokens: number; cacheReadTokens: number | undefined; model: string; cachePriced: boolean },
  ): (CacheBreakResult & { prevInputTokens: number }) | null {
    const prev = this.prevByScope.get(scope);
    this.prevByScope.set(scope, { inputTokens: cur.inputTokens, model: cur.model, justCompacted: false });
    if (cur.cacheReadTokens === undefined) return null;
    const armKey = `${scope}\u0000${cur.model}`;
    if (cur.cacheReadTokens > 0) this.armedByRead.add(armKey);
    if (!cur.cachePriced && !this.armedByRead.has(armKey)) return null;
    const result = detectCacheBreak(prev, {
      inputTokens: cur.inputTokens,
      cacheReadTokens: cur.cacheReadTokens,
      model: cur.model,
    });
    return { ...result, prevInputTokens: prev?.inputTokens ?? 0 };
  }

  /** The next call in `scope` follows a deliberate history rewrite: its miss is expected. */
  noteCompaction(scope: string): void {
    const prev = this.prevByScope.get(scope);
    if (prev) prev.justCompacted = true;
  }
}
