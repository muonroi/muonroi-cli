import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { atomicWriteJSON } from "../storage/atomic-io.js";
import type { ModelInfo, ModelTier, ReasoningEffort } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { muonroiHome } from "../utils/muonroi-home.js";
import { getCatalogUrl } from "./catalog-endpoint.js";

export { getCatalogUrl };

/** Self-hosted catalogs can allow keyless requests. */
export function getCatalogHeaders(): Record<string, string> {
  const key = process.env.MUONROI_CATALOG_API_KEY?.trim();
  return key && key.length > 0 ? { "X-API-Key": key } : {};
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** One peak window within a provider's local timezone (end_hour exclusive). */
export interface CatalogPeakHourWindow {
  start_hour: number;
  end_hour: number;
}

/** Peak-hour rule for a provider — sourced from vendor docs via catalog API. */
export interface CatalogProviderPeakHour {
  source_url: string;
  source_verified_at?: string;
  timezone: string;
  /** Single window — used when `windows` is absent (e.g. Z.ai 14–18). */
  start_hour?: number;
  end_hour?: number;
  /** Multiple peak windows (e.g. DeepSeek official: 09–12 and 14–18 UTC+8). */
  windows?: CatalogPeakHourWindow[];
  sensitive_model_ids: string[];
  fallback_model_id: string;
  switch_fallback_providers?: string[];
  peak_quota_multiplier?: number;
  off_peak_quota_multiplier?: number;
  policy_basis?: "official" | "heuristic";
  policy_note?: string;
}

export interface CatalogProviderPolicy {
  peak_hour?: CatalogProviderPeakHour;
}

/** Default council debate slot — one role mapped to a provider + model. */
export interface CatalogCouncilParticipant {
  role: "implement" | "verify" | "research";
  provider: string;
  tier?: "fast" | "balanced" | "premium";
  model_id?: string;
}

export interface CatalogCouncilRouting {
  /** Default true — spread implement/verify/research across providers when user has no roleModels. */
  prefer_multi_provider?: boolean;
  participants?: CatalogCouncilParticipant[];
}

/** One vision-backend slot for the text-only model proxy layer. */
export interface CatalogVisionProxySlot {
  provider: string;
  model_id: string;
  /**
   * Explicit OpenAI-compatible base URL for this slot. Lets the vision chain
   * reach a backend that is NOT a first-class `ProviderId` (the vision path is a
   * hand-rolled fetch, so it needs no adapter, keychain entry, or settings UI) —
   * and lets a slot override a provider whose default base cannot serve images.
   * Omitted → `apiBaseFor(provider)`.
   */
  api_base?: string;
  /**
   * Environment variable holding this slot's API key, for the same
   * outside-the-ProviderId-union case. Omitted → `loadKeyForProvider(provider)`.
   */
  api_key_env?: string;
}

export interface CatalogVisionProxyRouting {
  default?: CatalogVisionProxySlot;
  ocr?: CatalogVisionProxySlot;
  design?: CatalogVisionProxySlot;
  fallback_chain?: CatalogVisionProxySlot[];
}

export interface CatalogRouting {
  switch_provider_order?: string[];
  council?: CatalogCouncilRouting;
  vision_proxy?: CatalogVisionProxyRouting;
}

export interface CatalogDocument {
  version: string;
  updated_at: string;
  description?: string;
  models: CatalogModel[];
  routing?: CatalogRouting;
  provider_policies?: Record<string, CatalogProviderPolicy>;
}

/** Declared input/output modalities for one catalog row. */
export interface CatalogModalities {
  input: string[];
  output: string[];
}

export interface CatalogModel {
  id: string;
  name: string;
  provider: string;
  tier: string;
  context_window: number;
  max_output_tokens: number;
  input_price_per_million: number;
  output_price_per_million: number;
  cached_input_price_per_million?: number;
  cache_write_price_per_million?: number;
  /** Above this per-request input threshold, scale all input categories and output. */
  long_context_pricing?: {
    input_token_threshold: number;
    input_multiplier: number;
    output_multiplier: number;
  };
  /** Unit used by `unit_price` when the model is not billed per token. */
  pricing_unit?: string;
  /** Official price for `pricing_unit`, expressed in USD. */
  unit_price?: number;
  /** Provider account limits for this model, when published. */
  rate_limits?: CatalogRateLimits;
  reasoning: boolean;
  thinking_type?: string | null;
  supports_effort?: boolean;
  /** Provider pins temperature to this exact value (e.g. Moonshot/Kimi = 1). */
  fixed_temperature?: number | null;
  description: string;
  aliases?: string[];
  default_reasoning_effort?: string | null;
  supports_vision?: boolean;
  /** When false, model is selectable via -m but skipped by tier routing. */
  tier_routing?: boolean;
  /** Additional tiers for automatic routing (primary tier remains `tier`). */
  routing_tiers?: string[];
  roles?: string[];
  /**
   * What the model physically accepts and returns.
   *
   * NOT the same axis as `roles`: `roles` says which jobs a model may be
   * ASSIGNED, so a plain text model that carries no role tags is still a text
   * model. Filtering text work on `roles` would drop 7 rows that are ordinary
   * text (5 opencode-go LLMs) or text+vision (2 zai) models.
   *
   * Absent → text-in/text-out, so a catalog that predates this field (or a
   * third-party one that never adopts it) keeps every model selectable.
   * `validateCatalogModalityCoverage` checks that first-party models declare modalities.
   */
  modalities?: CatalogModalities;
  /**
   * Part E — model has NATIVE online web research (its own web_search / browsing
   * / Live Search), not just codebase read. Source of truth for whether the
   * council research phase can trust this model for online facts. Per-model
   * (audited), NOT per-provider. Absent → treated as false (safe: forces the
   * add-in fallback + a degraded-confidence log). Never inferred from provider.
   */
  native_web_research?: boolean;
  /**
   * Optional mechanism hint for HOW native web research is activated:
   * "live-search" (xAI) | "web-tool" | "browsing" (OpenAI Responses web_search)
   * | null. Advisory only — `native_web_research` is the gate.
   */
  web_research_kind?: string | null;
  /**
   * P0-5b — model emits its native `<tool_call>` markup as plain text when the
   * request carries no tool schemas. Arms the provider-boundary output guard.
   * Absent → the provider's capability class decides (StepFun defaults on).
   */
  emits_native_tool_call_markup?: boolean;
}

export interface CatalogRateLimits {
  concurrency?: number;
  requests_per_minute?: number;
  tokens_per_minute?: number;
}

// ─── Schema validation (catalog drift / corruption guard) ───────────────────
const CatalogModelSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    provider: z.string().min(1),
    tier: z.string().min(1),
    context_window: z.number(),
    max_output_tokens: z.number(),
    input_price_per_million: z.number(),
    output_price_per_million: z.number(),
    cached_input_price_per_million: z.number().optional(),
    cache_write_price_per_million: z.number().optional(),
    long_context_pricing: z
      .object({
        input_token_threshold: z.number().int().positive(),
        input_multiplier: z.number().positive(),
        output_multiplier: z.number().positive(),
      })
      .optional(),
    pricing_unit: z.string().optional(),
    unit_price: z.number().optional(),
    rate_limits: z
      .object({
        concurrency: z.number().int().positive().optional(),
        requests_per_minute: z.number().int().positive().optional(),
        tokens_per_minute: z.number().int().positive().optional(),
      })
      .optional(),
    reasoning: z.boolean(),
    thinking_type: z.string().nullable().optional(),
    supports_effort: z.boolean().optional(),
    fixed_temperature: z.number().nullable().optional(),
    description: z.string(),
    aliases: z.array(z.string()).optional(),
    default_reasoning_effort: z.string().nullable().optional(),
    supports_vision: z.boolean().optional(),
    tier_routing: z.boolean().optional(),
    routing_tiers: z.array(z.string()).optional(),
    roles: z.array(z.string()).optional(),
    modalities: z
      .object({
        input: z.array(z.enum(["text", "image", "audio"])).min(1),
        output: z.array(z.enum(["text", "image", "audio"])).min(1),
      })
      .optional(),
    native_web_research: z.boolean().optional(),
    web_research_kind: z.string().nullable().optional(),
    emits_native_tool_call_markup: z.boolean().optional(),
  })
  .loose();

const CatalogPeakHourWindowSchema = z.object({
  start_hour: z.number().int().min(0).max(23),
  end_hour: z.number().int().min(1).max(24),
});

const CatalogProviderPeakHourSchema = z
  .object({
    source_url: z.string().min(1),
    source_verified_at: z.string().optional(),
    timezone: z.string().min(1),
    start_hour: z.number().int().min(0).max(23).optional(),
    end_hour: z.number().int().min(1).max(24).optional(),
    windows: z.array(CatalogPeakHourWindowSchema).min(1).optional(),
    sensitive_model_ids: z.array(z.string().min(1)).min(1),
    fallback_model_id: z.string().min(1),
    switch_fallback_providers: z.array(z.string().min(1)).optional(),
    peak_quota_multiplier: z.number().optional(),
    off_peak_quota_multiplier: z.number().optional(),
    policy_basis: z.enum(["official", "heuristic"]).optional(),
    policy_note: z.string().optional(),
  })
  .refine((d) => (d.windows?.length ?? 0) > 0 || (d.start_hour != null && d.end_hour != null), {
    message: "peak_hour requires windows or start_hour+end_hour",
  })
  .loose();

/**
 * A vision-proxy backend slot. `api_base` / `api_key_env` let the chain reach a
 * vision-only backend that is not a first-class provider (see the field docs on
 * CatalogVisionProxySlot).
 */
const VisionProxySlotSchema = z
  .object({
    provider: z.string().min(1),
    model_id: z.string().min(1),
    api_base: z.string().min(1).optional(),
    api_key_env: z.string().min(1).optional(),
  })
  .loose();

const CatalogResponseSchema = z
  .object({
    version: z.string(),
    updated_at: z.string(),
    description: z.string().optional(),
    models: z.array(CatalogModelSchema).min(1),
    routing: z
      .object({
        switch_provider_order: z.array(z.string().min(1)).optional(),
        council: z
          .object({
            prefer_multi_provider: z.boolean().optional(),
            participants: z
              .array(
                z
                  .object({
                    role: z.enum(["implement", "verify", "research"]),
                    provider: z.string().min(1),
                    tier: z.enum(["fast", "balanced", "premium"]).optional(),
                    model_id: z.string().min(1).optional(),
                  })
                  .loose(),
              )
              .optional(),
          })
          .optional(),
        vision_proxy: z
          .object({
            default: VisionProxySlotSchema.optional(),
            ocr: VisionProxySlotSchema.optional(),
            design: VisionProxySlotSchema.optional(),
            fallback_chain: z.array(VisionProxySlotSchema).optional(),
          })
          .optional(),
      })
      .optional(),
    provider_policies: z
      .record(
        z.string(),
        z
          .object({
            peak_hour: CatalogProviderPeakHourSchema.optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

/** Server serializers may emit explicit null for unset optional fields. */
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === null) continue;
    out[k] = stripNulls(v);
  }
  return out;
}

export function safeValidateCatalogDocument(raw: unknown): CatalogDocument | null {
  const parsed = CatalogResponseSchema.safeParse(stripNulls(raw));
  if (!parsed.success) return null;
  return parsed.data as CatalogDocument;
}

/** @deprecated Use safeValidateCatalogDocument — kept for callers that only need models. */
export function safeValidateCatalog(raw: unknown): CatalogModel[] | null {
  return safeValidateCatalogDocument(raw)?.models ?? null;
}

/** Validate persisted documents strictly, without normalizing optional fields. */
export function validateStaticCatalogDocument(raw: unknown, source: string): CatalogDocument {
  const parsed = CatalogResponseSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`Malformed catalog at ${source}: ${issues}`);
  }
  return parsed.data as CatalogDocument;
}

export function validateStaticCatalog(raw: unknown, source: string): CatalogModel[] {
  return validateStaticCatalogDocument(raw, source).models;
}

// Each CLI process tries the server first. Only a live, validated response
// earns a memory TTL. Disk recovery must not delay a later online refresh.
let cached: { file: string; document: CatalogDocument; expires: number } | undefined;

export async function fetchCatalogDocument(): Promise<CatalogDocument> {
  const url = getCatalogUrl();
  const headers = getCatalogHeaders();
  const identity = createHash("sha256")
    .update(JSON.stringify([url, headers["X-API-Key"] ?? null]))
    .digest("hex");
  const file = path.join(muonroiHome(), "catalog", `${identity}.json`);
  if (cached?.file === file && Date.now() < cached.expires) return cached.document;
  cached = undefined;

  let document: CatalogDocument | null = null;
  let failure = "invalid catalog response";
  let status: number | undefined;
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000), redirect: "error" });
    status = response.status;
    if (response.ok) {
      document = safeValidateCatalogDocument(await response.json());
    } else {
      failure = `HTTP ${status}`;
    }
  } catch (error) {
    // Fetch errors may include a URL with credentials and parser errors may
    // include response contents. Only expose the operation and error class.
    const operation = status === undefined ? "request failed" : "invalid catalog response";
    failure = `${operation} (${error instanceof Error ? error.name : "unknown error"})`;
  }

  if (document) {
    try {
      await atomicWriteJSON(file, document);
    } catch (error) {
      logger.file("warn", "cli", "Could not save the model catalog for offline use", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    cached = { file, document, expires: Date.now() + CACHE_TTL_MS };
    return document;
  }

  const hint = "Check MUONROI_CATALOG_URL and MUONROI_CATALOG_API_KEY.";
  if (status === 401 || status === 403) {
    logger.file("error", "cli", "Model catalog access denied", { status });
    throw new Error(`Model catalog access denied (${failure}). ${hint}`);
  }

  try {
    const stored = JSON.parse(await readFile(file, "utf8"));
    const recovered = validateStaticCatalogDocument(stored, "offline cache");
    logger.file("warn", "cli", "Using the last validated model catalog", { failure, status });
    return recovered;
  } catch (error) {
    const cacheError =
      error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : String(error);
    logger.file("error", "cli", "Model catalog unavailable", { failure, status, cacheError });
    throw new Error(
      `Model catalog unavailable (${failure}). No valid offline cache for this endpoint and credential. ` +
        `Reconnect and run "muonroi-cli models" to populate it. ${hint}`,
    );
  }
}

export async function fetchCatalog(): Promise<CatalogModel[]> {
  return (await fetchCatalogDocument()).models;
}

export function catalogModelToModelInfo(m: CatalogModel): ModelInfo {
  return {
    id: m.id,
    name: m.name,
    contextWindow: m.context_window,
    // `0` is the catalog's "not published / not applicable" sentinel, NOT a
    // ceiling of zero — 7 of 42 models carry it (six StepFun audio/image
    // models, plus step-3.7-flash whose description says the limit "is not
    // published"). Mapping it to `undefined` keeps a downstream budget
    // resolver from ever requesting `max_tokens: 0`.
    maxOutputTokens: m.max_output_tokens > 0 ? m.max_output_tokens : undefined,
    inputPrice: m.input_price_per_million,
    outputPrice: m.output_price_per_million,
    cachedInputPrice: m.cached_input_price_per_million,
    cacheWritePrice: m.cache_write_price_per_million,
    longContextPricing: m.long_context_pricing
      ? {
          inputTokenThreshold: m.long_context_pricing.input_token_threshold,
          inputMultiplier: m.long_context_pricing.input_multiplier,
          outputMultiplier: m.long_context_pricing.output_multiplier,
        }
      : undefined,
    reasoning: m.reasoning,
    description: m.description,
    tier: m.tier as ModelTier | undefined,
    provider: m.provider,
    aliases: m.aliases,
    supportsReasoningEffort: m.supports_effort ?? false,
    fixedTemperature: m.fixed_temperature ?? undefined,
    defaultReasoningEffort: (m.default_reasoning_effort as ReasoningEffort) ?? undefined,
    thinkingType: m.thinking_type as ModelInfo["thinkingType"],
    supportsVision: m.supports_vision ?? true,
    tierRouting: m.tier_routing ?? true,
    routingTiers: m.routing_tiers as ModelInfo["routingTiers"],
    roles: m.roles,
    modalities: m.modalities as ModelInfo["modalities"],
    nativeWebResearch: m.native_web_research ?? false,
    emitsNativeToolCallMarkup: m.emits_native_tool_call_markup,
    // Declared provider limits must SURVIVE into runtime. Omitting this mapping
    // is what made `rate_limits` a dead field: it was typed above, validated by
    // `CatalogModelSchema`, asserted by catalog-validation.test.ts, and then
    // dropped here — so nine stepfun models published `requests_per_minute: 10`
    // that no production code could read, and a /ideal run died to HTTP 429
    // "current: 11, limit: 10". Consumed by src/providers/rate-limiter.ts.
    // `undefined` (catalog declares nothing) means unpaced, never "zero".
    rateLimits: m.rate_limits
      ? {
          concurrency: m.rate_limits.concurrency,
          requestsPerMinute: m.rate_limits.requests_per_minute,
          tokensPerMinute: m.rate_limits.tokens_per_minute,
        }
      : undefined,
  };
}

/** @testonly List missing modality declarations in a first-party catalog. */
export function validateCatalogModalityCoverage(doc: CatalogDocument): string[] {
  return doc.models.filter((m) => !m.modalities).map((m) => `${m.provider}/${m.id}`);
}
