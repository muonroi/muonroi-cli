export interface ContextStats {
  contextWindow: number;
  usedTokens: number;
  remainingTokens: number;
  ratioUsed: number;
  ratioRemaining: number;
}

interface ContextStatsSource {
  getContextStats(contextWindow: number, inFlightText?: string): ContextStats;
}

/** Cheap token estimate for text still streaming (about 4 chars per token). */
export function estimateInFlightTokens(text: string): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

/** Add the live stream's estimate to history stats, clamped to the window. */
export function withInFlightTokens(history: ContextStats, inFlightText: string): ContextStats {
  const { contextWindow } = history;
  const usedTokens = Math.min(contextWindow, history.usedTokens + estimateInFlightTokens(inFlightText));
  const remainingTokens = Math.max(0, contextWindow - usedTokens);
  return {
    contextWindow,
    usedTokens,
    remainingTokens,
    ratioUsed: usedTokens / contextWindow,
    ratioRemaining: remainingTokens / contextWindow,
  };
}

/**
 * `getContextStats` rebuilds the system prompt and tokenizes the whole history.
 * The stream view now updates up to ~60 times a second, so the history part is
 * computed only when one of `historyKeys` (or the agent, model id or window)
 * changes, and the streaming text is added with the cheap estimate above. The
 * model id is a key of its own: the system prompt and tokenizer follow the
 * model, and a switch between models with the same window must recompute.
 */
export function createContextStatsReader(): (
  agent: ContextStatsSource,
  modelId: string,
  contextWindow: number | undefined,
  historyKeys: readonly unknown[],
  inFlightText: string,
) => ContextStats | null {
  let cached: {
    agent: ContextStatsSource;
    modelId: string;
    contextWindow: number;
    historyKeys: readonly unknown[];
    stats: ContextStats;
  } | null = null;
  return (agent, modelId, contextWindow, historyKeys, inFlightText) => {
    if (!contextWindow) return null;
    const stale =
      cached === null ||
      cached.agent !== agent ||
      cached.modelId !== modelId ||
      cached.contextWindow !== contextWindow ||
      cached.historyKeys.length !== historyKeys.length ||
      historyKeys.some((key, i) => key !== cached!.historyKeys[i]);
    if (stale) {
      cached = { agent, modelId, contextWindow, historyKeys, stats: agent.getContextStats(contextWindow) };
    }
    return withInFlightTokens(cached!.stats, inFlightText);
  };
}
