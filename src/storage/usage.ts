import { getModelInfo } from "../models/registry.js";
import { hasUnknownPrice } from "../providers/custom/catalog.js";
import type { UsageEvent, UsageSource } from "../types/index";
import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";
import { getSessionChain } from "./transcript";

interface UsageRow {
  id: number;
  session_id: string;
  message_seq: number | null;
  source: UsageSource;
  model: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost_micros: number;
  created_at: string;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

export interface TokenUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export function recordUsageEvent(
  sessionId: string,
  source: UsageSource,
  model: string,
  usage?: TokenUsageLike,
  messageSeq?: number | null,
  pilActive = false,
  enrichmentDelta = 0,
  providerOptionsShape: string | null = null,
): void {
  if (!usage) return;

  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
  if (inputTokens <= 0 && outputTokens <= 0 && totalTokens <= 0) return;

  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheCreationTokens = usage.cacheCreationTokens ?? 0;
  // `cost_micros` is NOT NULL, so an unpriced model (custom provider) stores 0 here. That 0 is
  // "unknown", not "free": readers tell the two apart by the model (`hasUnknownPrice`).
  const costMicros = estimateCostMicros(model, inputTokens, outputTokens, cacheReadTokens) ?? 0;
  getDatabase()
    .prepare(`
    INSERT INTO usage_events (
      session_id, message_seq, source, model, input_tokens, output_tokens, total_tokens, cost_micros, created_at,
      pil_active, enrichment_delta, cache_read_tokens, cache_creation_tokens, provider_options_shape
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
    .run(
      sessionId,
      messageSeq ?? null,
      source,
      model,
      inputTokens,
      outputTokens,
      totalTokens,
      costMicros,
      new Date().toISOString(),
      pilActive ? 1 : 0,
      enrichmentDelta,
      cacheReadTokens,
      cacheCreationTokens,
      providerOptionsShape,
    );
}

export function getSessionTotalTokens(sessionId: string): number {
  const chain = getSessionChain(sessionId);
  const placeholders = chain.map(() => "?").join(",");
  const row = getDatabase()
    .prepare(`
    SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens
    FROM usage_events
    WHERE session_id IN (${placeholders})
  `)
    .get(...chain) as { total_tokens: number } | undefined;

  const total = row?.total_tokens ?? 0;
  logger.debug("storage", "Calculated session total tokens from chain", {
    sessionId,
    chainLength: chain.length,
    totalTokens: total,
  });
  return total;
}

/** USD billed to the session family by `usage_events` rows created at or after `sinceIso` (ISO timestamps sort as text). */
export function sumSessionCostUsdSince(sessionId: string, sinceIso: string): number {
  const chain = getSessionChain(sessionId);
  if (chain.length === 0) return 0;
  const row = getDatabase()
    .prepare(`
    SELECT COALESCE(SUM(cost_micros), 0) AS micros
    FROM usage_events
    WHERE session_id IN (${chain.map(() => "?").join(",")}) AND created_at >= ?
  `)
    .get(...chain, sinceIso) as { micros: number } | undefined;
  return (row?.micros ?? 0) / 1_000_000;
}

export function listSessionUsage(sessionId: string): UsageEvent[] {
  const chain = getSessionChain(sessionId);
  const placeholders = chain.map(() => "?").join(",");
  const rows = getDatabase()
    .prepare(`
    SELECT id, session_id, message_seq, source, model, input_tokens, output_tokens, total_tokens, cost_micros, created_at, cache_read_tokens, cache_creation_tokens
    FROM usage_events
    WHERE session_id IN (${placeholders})
    ORDER BY id ASC
  `)
    .all(...chain) as UsageRow[];

  logger.debug("storage", "Retrieved session usage events from chain", {
    sessionId,
    chainLength: chain.length,
    eventCount: rows.length,
  });
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    messageSeq: row.message_seq,
    source: row.source,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.total_tokens,
    costMicros: row.cost_micros,
    createdAt: new Date(row.created_at),
    cacheReadTokens: row.cache_read_tokens ?? 0,
    cacheCreationTokens: row.cache_creation_tokens ?? 0,
  }));
}

/**
 * Models with no published price among the usage_events of `chain` (optionally only rows created
 * before `beforeIso`). Their calls are stored as cost_micros = 0, which means "unknown", not "free".
 */
export function unpricedModelsInChain(chain: readonly string[], beforeIso?: string): string[] {
  if (chain.length === 0) return [];
  const placeholders = chain.map(() => "?").join(",");
  const rows = getDatabase()
    .prepare(
      `SELECT DISTINCT model FROM usage_events WHERE session_id IN (${placeholders})${beforeIso ? " AND created_at < ?" : ""}`,
    )
    .all(...chain, ...(beforeIso ? [beforeIso] : [])) as Array<{ model: string }>;
  return rows.map((r) => r.model).filter((m) => hasUnknownPrice(getModelInfo(m)));
}

/** Micro-USD for one call, or null when the model publishes no price (never NaN). */
function estimateCostMicros(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
): number | null {
  const info = getModelInfo(model);
  if (!info) return 0;
  if (hasUnknownPrice(info)) return null;
  const cachedPrice = info.cachedInputPrice ?? info.inputPrice * 0.1;
  const nonCachedInput = Math.max(0, inputTokens - cacheReadTokens);
  return Math.round(nonCachedInput * info.inputPrice + cacheReadTokens * cachedPrice + outputTokens * info.outputPrice);
}
