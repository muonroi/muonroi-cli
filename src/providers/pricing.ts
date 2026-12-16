/** Model prices come exclusively from the loaded server catalog. */
import { MODELS } from "../models/registry.js";

export interface PricePerMillion {
  input_per_million_usd: number;
  output_per_million_usd: number;
  /**
   * Optional cache-hit input price (per million tokens). When the provider
   * surfaces a cached-input rate (DeepSeek's prompt-cache hit, OpenAI cached
   * input, Anthropic cache-read), set this. Cost engines should bill the
   * cached portion at this rate and the miss portion at input_per_million_usd.
   * If omitted, treat input as fully un-cached.
   */
  cached_input_per_million_usd?: number;
  /**
   * Optional Anthropic-style cache-write surcharge per million. Anthropic
   * charges 1.25× input for cache writes; cost engines that track writes
   * separately can use this. Most providers won't set it.
   */
  cache_write_per_million_usd?: number;
}

/** Missing models have unknown rates. Stored historical costs are never re-priced here. */
export function lookupPricing(provider: string, model: string, inputTokens = 0): PricePerMillion | undefined {
  const catalogModel = MODELS.find((m) => m.provider === provider && (m.id === model || m.aliases?.includes(model)));
  if (catalogModel && catalogModel.inputPrice != null) {
    const longContext = catalogModel.longContextPricing;
    const premium = longContext && inputTokens > longContext.inputTokenThreshold;
    const inputMultiplier = premium ? longContext.inputMultiplier : 1;
    const outputMultiplier = premium ? longContext.outputMultiplier : 1;
    return {
      input_per_million_usd: catalogModel.inputPrice * inputMultiplier,
      output_per_million_usd: catalogModel.outputPrice * outputMultiplier,
      ...(catalogModel.cachedInputPrice != null
        ? { cached_input_per_million_usd: catalogModel.cachedInputPrice * inputMultiplier }
        : {}),
      ...(catalogModel.cacheWritePrice != null
        ? { cache_write_per_million_usd: catalogModel.cacheWritePrice * inputMultiplier }
        : {}),
    };
  }
  return undefined;
}
