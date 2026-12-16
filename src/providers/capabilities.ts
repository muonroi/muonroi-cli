/**
 * src/providers/capabilities.ts
 *
 * Per-provider capability flags. Each provider quirks differently:
 *   - DeepSeek models leak `<｜DSML｜>` control tokens into
 *     JSON tool inputs, breaking Zod validation for plain-text schemas.
 *   - OpenAI / Anthropic handle structured tool calls reliably.
 *   - Local Ollama models vary wildly per checkpoint — treat conservatively.
 *
 * The PIL Layer 6 output module queries these flags before offering a
 * `respond_<task>` response tool to the LLM. When a flag returns false the
 * tool is dropped and the orchestrator falls back to the OUTPUT RULES
 * suffix instead — same UX, zero parser failures.
 *
 * To add a new quirk:
 *   1. Add a method to ProviderCapabilities.
 *   2. Default it on the base class to the "reliable" answer.
 *   3. Override on the specific provider's subclass.
 *   4. Wire any call sites that need the new flag.
 *
 * To add a new provider:
 *   1. Create a new subclass extending one of the bases below (or
 *      ProviderCapabilitiesBase directly).
 *   2. Register a singleton instance in CAPABILITIES.
 *   3. Add the ProviderId to src/providers/types.ts if not already present.
 */

import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { sanitizeCorruptedThinkingBlocks } from "../orchestrator/reasoning.js";
import type { ModelInfo } from "../types/index.js";
import { consoleUrlFor } from "./endpoints.js";
import type { ProviderId } from "./types.js";

/**
 * Context passed to `buildProviderOptions`. Each provider picks the fields it
 * needs (anthropic.thinking budget is model-only; openai.promptCacheKey wants
 * `sessionId`; reasoningEffort is the user-resolved value or undefined).
 */
export interface BuildProviderOptionsCtx {
  model: ModelInfo | undefined;
  /**
   * Session id used to derive a stable OpenAI promptCacheKey. Omitted at
   * `resolveModelRuntime` time (no session known yet) and supplied later by
   * `buildTurnProviderOptions` in runtime.ts.
   */
  sessionId?: string;
  /** Resolved reasoning effort from user settings (overrides model default). */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  /**
   * "Spend NOTHING on reasoning for this call." Set by throwaway format-only
   * calls (the PIL classifier) whose whole output is a fixed one-line shape —
   * chain-of-thought buys nothing there and costs the call its latency budget.
   *
   * Distinct from `reasoningEffort: "low"`, which only picks the cheapest of the
   * efforts a provider EXPOSES; this asks a provider that force-enables thinking
   * server-side to turn it off entirely. Providers that cannot are free to
   * ignore it.
   */
  minimizeReasoning?: boolean;
}

/** Input to `cacheAffinity`: the stable per-session key (see computePromptCacheKey). */
export interface CacheAffinityCtx {
  /** `computePromptCacheKey(sessionId)` — one stable value per session / worker seed. */
  sessionKey: string | undefined;
  model?: ModelInfo;
}

/** What a provider must send so every call of one session hits the same prompt cache. */
export interface CacheAffinity {
  /** HTTP request headers; attached to every call of a resolved model by `resolveModelRuntime`. */
  headers?: Record<string, string>;
  /** AI SDK providerOptions; folded in by the provider's own `buildProviderOptions(sessionId)`. */
  providerOptions?: Record<string, unknown>;
}

/** Kill switch for the header-based affinity (xai, opencode-go): `MUONROI_CACHE_AFFINITY=0`. */
export function cacheAffinityHeadersEnabled(): boolean {
  return process.env.MUONROI_CACHE_AFFINITY !== "0";
}

function headerAffinity(header: string, sessionKey: string | undefined): CacheAffinity | undefined {
  if (!sessionKey || !cacheAffinityHeadersEnabled()) return undefined;
  return { headers: { [header]: sessionKey } };
}

/**
 * The contract every provider exposes for capability queries.
 * Add methods here as new quirks are discovered — keep the base class
 * defaults aligned with the most reliable provider so new providers
 * "just work" until proven otherwise.
 */
export interface ProviderCapabilities {
  /** Extra workspace selection needed by API keys that are not workspace-scoped. */
  workspaceSetup(): { header: string; idPrefix: string; help: string } | undefined;
  /**
   * True when the provider can reliably emit Zod-validated tool-call input
   * for a `respond_<taskType>` tool. False forces PIL Layer 6 to drop the
   * tool and rely on plain-text output rules instead.
   */
  supportsResponseTool(taskType: string): boolean;
  /**
   * True when the model accepts client-supplied tool schemas in the request.
   * False forces the orchestrator to drop tools (empty ToolSet) and rely on
   * plain-text output for that model. Mirrors the catalog flag
   * `ModelInfo.supportsClientTools` (default true unless explicitly false).
   */
  supportsClientTools(model: ModelInfo | undefined): boolean;
  /**
   * True when the model can only be invoked via the provider's "responses"
   * endpoint (vs chat-completions). Mirrors `ModelInfo.responsesOnly`.
   * OpenAI reasoning routing is fully handled by `OpenAIProviderCapabilities`
   * — `runtime.ts` is a thin dispatcher that delegates here.
   */
  usesResponsesAPI(model: ModelInfo | undefined): boolean;
  /**
   * True when the provider accepts the given top-level streamText param for
   * this model. False signals the orchestrator (and `shouldDropParam`) to
   * omit the field from the request body.
   *   - "maxOutputTokens" mirrors `ModelInfo.supportsMaxOutputTokens`.
   *   - "temperature" / "topP" return false for reasoning models, which
   *     silently ignore them on the provider side.
   */
  acceptsParam(param: "maxOutputTokens" | "temperature" | "topP", model: ModelInfo | undefined): boolean;
  /**
   * Transform conversation history before sending to the provider. Default is
   * identity (returns input by reference). Providers override when they
   * reject specific message parts — e.g. a DeepSeek thinking-mode endpoint
   * that returns HTTP 400 code 20015 when assistant `reasoning` parts are
   * present, because @ai-sdk/openai-compatible does not serialize them as the
   * `reasoning_content` field the endpoint expects.
   */
  sanitizeHistory<T>(messages: readonly T[]): readonly T[];
  /**
   * Build provider-specific options object (AI SDK `providerOptions` shape).
   * Returns undefined when no options needed. Each provider handles its own
   * keys (anthropic.thinking, openai.promptCacheKey/reasoningEffort,
   * xai.reasoningEffort, etc.). Centralizes the branch logic that used to
   * live inline in resolveModelRuntime + orchestrator.processMessage.
   *
   * Phase 12.2-G3 — invoked twice:
   *   1. At resolve time without sessionId → produces stable bits (thinking,
   *      reasoningEffort) attached to ResolvedModelRuntime.providerOptions.
   *   2. Per turn via `buildTurnProviderOptions` with sessionId → adds
   *      openai.promptCacheKey on top of the resolve-time bits.
   */
  buildProviderOptions(ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined;
  /**
   * URL to the provider's signup / console page where the user can issue an
   * API key. Shown by the wizard and by the no-key error messages in
   * src/index.ts. Phase 12.2-G5: replaces inlined `consoleUrlFor("anthropic")`
   * literals.
   */
  consoleSignupURL(): string;
  /**
   * Describes how this provider reports prompt-cache reads in the AI SDK
   * `usage` object. `readField` is the property name (`cachedInputTokens` for
   * most providers, `promptCacheHitTokens` for DeepSeek-shaped APIs).
   * `creationSupported` is true only when the provider also emits cache
   * creation tokens (currently anthropic only — see C1 in cost-forensics).
   */
  cacheMetricLayout(): { readField: string; creationSupported: boolean };
  /**
   * Style of the system-prompt the orchestrator builds for this provider.
   * `"anthropic"` keeps the native tools section; `"openai"` and `"generic"`
   * strip the tools section and append the NON_ANTHROPIC_TOOL_PREAMBLE so
   * non-Anthropic tokenizers handle tool routing the same way.
   */
  systemPromptStyle(): "anthropic" | "openai" | "generic";
  /**
   * True when this model is known to emit its NATIVE tool-call markup as plain
   * text `content` on a request that carries no tool schemas (P0-5b). Measured
   * on StepFun 2026-09-04 — see `src/providers/tool-markup-guard.ts` and
   * SELF-IMPROVEMENT-PLAN §4.1. Gates the provider-boundary output guard, so no
   * call site ever compares a provider id itself (Zero Hardcode Rule).
   *
   * Default reads the catalog flag `ModelInfo.emitsNativeToolCallMarkup`, so a
   * newly-observed model on any provider opts in from `the model catalog API` alone.
   */
  emitsNativeToolCallMarkup(model: ModelInfo | undefined): boolean;
  /**
   * Prompt-cache affinity: what the client must send so every call of one
   * session is routed to the same cache. Default: nothing (providers with
   * automatic caching, or Anthropic, whose `cache_control` breakpoints are
   * placed on messages by the orchestrator). Override only for a mechanism the
   * provider documents.
   */
  cacheAffinity(ctx: CacheAffinityCtx): CacheAffinity | undefined;
  /**
   * True when the provider takes several LEADING system messages as separate
   * units, so the council can send its shared brief as its own message (R1):
   *   - OpenAI (Responses / Codex): each becomes its own `developer` input item;
   *     the ChatGPT backend reuses cache at item boundaries — live-verified
   *     (cache-exp Experiment 4; probe 9 on b93e73a1, 0 HTTP 400).
   *   - Anthropic: the SDK groups consecutive system messages into system blocks.
   * Default false: the createOpenAICompatible chat gateways have never been
   * sent two leading system messages (the main loop sends ONE string to
   * non-Claude models), so they get the parts joined into one string until a
   * provider is verified.
   */
  separateSystemMessages(): boolean;
}

/**
 * Default capability set — the "reliable provider" answers. Subclasses
 * override individual methods when the provider has a known quirk.
 */
class ReliableProviderCapabilities implements ProviderCapabilities {
  workspaceSetup(): { header: string; idPrefix: string; help: string } | undefined {
    return undefined;
  }
  supportsResponseTool(_taskType: string): boolean {
    return true;
  }
  supportsClientTools(model: ModelInfo | undefined): boolean {
    return model?.supportsClientTools !== false;
  }
  usesResponsesAPI(model: ModelInfo | undefined): boolean {
    return model?.responsesOnly === true;
  }
  acceptsParam(param: "maxOutputTokens" | "temperature" | "topP", model: ModelInfo | undefined): boolean {
    if (param === "maxOutputTokens") {
      return model?.supportsMaxOutputTokens !== false;
    }
    if (param === "temperature" || param === "topP") {
      return model?.reasoning !== true;
    }
    return true;
  }
  sanitizeHistory<T>(messages: readonly T[]): readonly T[] {
    return messages;
  }
  buildProviderOptions(_ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined {
    return undefined;
  }
  consoleSignupURL(): string {
    return "https://console.anthropic.com/settings/keys";
  }
  cacheMetricLayout(): { readField: string; creationSupported: boolean } {
    return { readField: "cachedInputTokens", creationSupported: false };
  }
  systemPromptStyle(): "anthropic" | "openai" | "generic" {
    return "generic";
  }
  emitsNativeToolCallMarkup(model: ModelInfo | undefined): boolean {
    return model?.emitsNativeToolCallMarkup === true;
  }
  cacheAffinity(_ctx: CacheAffinityCtx): CacheAffinity | undefined {
    return undefined;
  }
  separateSystemMessages(): boolean {
    return false;
  }
}

/** OpenAI-compatible transports serialize this catalog-gated option to reasoning_effort. */
class CompatibleEffortProviderCapabilities extends ReliableProviderCapabilities {
  override buildProviderOptions(ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined {
    const model = ctx.model;
    if (!model?.provider || model.supportsReasoningEffort !== true) return undefined;
    const reasoningEffort = ctx.minimizeReasoning
      ? "low"
      : (ctx.reasoningEffort ?? model.defaultReasoningEffort ?? "medium");
    // Forced-thinking GLM endpoints accept low/high/max. The CLI's fixed
    // effort choices intersect that set at low and high.
    const effort = model.thinkingType === "forced" && reasoningEffort !== "low" ? "high" : reasoningEffort;
    return { [model.provider]: { reasoningEffort: effort } };
  }
}

/**
 * F1: derive a stable OpenAI prompt-cache key from the session id.
 * Identical hash logic as runtime.ts:computePromptCacheKey — kept here to
 * avoid a runtime->capabilities import cycle. Both functions MUST stay in
 * sync (the F1 cost-leak spec is the canary).
 */
function computePromptCacheKey(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

/**
 * Anthropic thinking is a provider-specific option. Budget tokens depend on
 * the model's catalog flag (`adaptive` → larger budget; `enabled` → smaller).
 * Note: the orchestrator further mutates this object per task type at the
 * call site (see processMessage taskType branch); that override remains in
 * the orchestrator because it depends on PIL task-type context.
 */
class AnthropicProviderCapabilities extends ReliableProviderCapabilities {
  override separateSystemMessages(): boolean {
    return true;
  }
  override sanitizeHistory<T>(messages: readonly T[]): readonly T[] {
    return sanitizeCorruptedThinkingBlocks(messages as readonly ModelMessage[]) as readonly T[];
  }
  override workspaceSetup() {
    return {
      header: "anthropic-workspace-id",
      idPrefix: "wrkspc_",
      help: "Find the workspace ID in Claude Console > Settings > Workspaces (ID column).",
    };
  }
  override buildProviderOptions(ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined {
    const m = ctx.model;
    // Omit explicit thinking options for format-only calls. Provider defaults
    // still apply: models with always-on thinking cannot disable it this way.
    if (ctx.minimizeReasoning) return undefined;
    if (m?.thinkingType === "adaptive") {
      const effort = m.supportsReasoningEffort ? (ctx.reasoningEffort ?? m.defaultReasoningEffort) : undefined;
      return { anthropic: { thinking: { type: "adaptive" }, ...(effort ? { effort } : {}) } };
    }
    if (m?.thinkingType === "enabled") {
      return { anthropic: { thinking: { type: "enabled", budgetTokens: 8_000 } } };
    }
    return undefined;
  }
  override consoleSignupURL(): string {
    return consoleUrlFor("anthropic");
  }
  override cacheMetricLayout(): { readField: string; creationSupported: boolean } {
    return { readField: "cachedInputTokens", creationSupported: true };
  }
  override systemPromptStyle(): "anthropic" | "openai" | "generic" {
    return "anthropic";
  }
}

/**
 * OpenAI: reasoning models require the Responses API (was hardcoded in
 * runtime.ts:185 — now centralized). Provider options merge reasoningEffort
 * (resolve-time, no session needed) with promptCacheKey (per-turn, derived
 * from sessionId — see F1 in src/providers/runtime.ts).
 */
class OpenAIProviderCapabilities extends ReliableProviderCapabilities {
  override separateSystemMessages(): boolean {
    return true;
  }
  override usesResponsesAPI(model: ModelInfo | undefined): boolean {
    return model?.responsesOnly === true || model?.reasoning === true;
  }
  override buildProviderOptions(ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined {
    const m = ctx.model;
    const openai: Record<string, unknown> = {};
    // The SDK's model-name heuristics can lag the catalog. Its Responses
    // serializer needs this override to retain effort for newer reasoning models.
    if (m?.reasoning) openai.forceReasoning = true;
    if (m?.supportsReasoningEffort) {
      openai.reasoningEffort = ctx.reasoningEffort ?? m.defaultReasoningEffort ?? "medium";
    }
    const affinity = this.cacheAffinity({ sessionKey: computePromptCacheKey(ctx.sessionId), model: m });
    Object.assign(openai, affinity?.providerOptions?.openai);
    return Object.keys(openai).length > 0 ? { openai } : undefined;
  }
  /**
   * Body `prompt_cache_key` (https://developers.openai.com/api/docs/guides/prompt-caching).
   * The ChatGPT/Codex OAuth backend ignores it and keys on `session-id` /
   * `thread-id` headers instead — derived from this body key by the OAuth
   * transport wrapper (oauth-session-headers.ts), not here.
   */
  override cacheAffinity(ctx: CacheAffinityCtx): CacheAffinity | undefined {
    if (!ctx.sessionKey) return undefined;
    return { providerOptions: { openai: { promptCacheKey: ctx.sessionKey } } };
  }
  override consoleSignupURL(): string {
    return consoleUrlFor("openai");
  }
  override systemPromptStyle(): "anthropic" | "openai" | "generic" {
    return "openai";
  }
}

/**
 * xAI Grok supports OpenAI-style reasoning effort via the `xai` namespace.
 */
class XAIProviderCapabilities extends ReliableProviderCapabilities {
  override buildProviderOptions(ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined {
    const m = ctx.model;
    if (m?.supportsReasoningEffort) {
      return { xai: { reasoningEffort: ctx.reasoningEffort ?? m.defaultReasoningEffort ?? "medium" } };
    }
    return undefined;
  }
  override consoleSignupURL(): string {
    return consoleUrlFor("xai");
  }
  /** https://docs.grok.com/developers/advanced-api-usage/prompt-caching/maximizing-cache-hits */
  override cacheAffinity(ctx: CacheAffinityCtx): CacheAffinity | undefined {
    return headerAffinity("x-grok-conv-id", ctx.sessionKey);
  }
}

/**
 * DeepSeek quirk: special tokens like `<｜DSML｜>` leak into
 * tool-call JSON bodies, failing Zod validation. Plain-text schemas
 * (`respond_general`) are hit hardest because the model can't recover
 * from a malformed string field. Structured schemas (`respond_plan`,
 * `respond_debug`) survive because the JSON contains nested keys that
 * keep the model on rails.
 *
 * Empirical evidence: session 528ffe653f16 — 8 retries of
 * `respond_general` all returned `{"response": "</｜DSML｜inv..."}` style
 * malformed bodies before the model fell back to free-form text.
 */
class DeepSeekProviderCapabilities extends ReliableProviderCapabilities {
  override supportsResponseTool(taskType: string): boolean {
    if (taskType === "general") return false;
    return true;
  }
  override consoleSignupURL(): string {
    return consoleUrlFor("deepseek");
  }
  override cacheMetricLayout(): { readField: string; creationSupported: boolean } {
    // DeepSeek emits cache reads only — never cache_creation_tokens (see C1
    // in src/cli/cost-forensics.ts).
    return { readField: "promptCacheHitTokens", creationSupported: false };
  }
  // `@ai-sdk/openai-compatible@2.0.42` serializes assistant reasoning parts as
  // `reasoning_content` on the wire — BUT only for turns that actually carry a
  // reasoning part. In a multi-step tool loop some assistant turns make a tool
  // call with NO reasoning (e.g. a quick todo_write), and those serialize
  // WITHOUT a `reasoning_content` key. A DeepSeek thinking-mode validator
  // then rejects the whole request (HTTP 400 / code 20015, verified on a live
  // wire body). The native round-trip is therefore necessary but NOT
  // sufficient. The real fix lives in the provider strategies'
  // `transformRequestBody` (see strategies/thinking-mode.ts): backfill
  // `reasoning_content: ""` onto every assistant turn (default), or disable
  // thinking via MUONROI_DEEPSEEK_DISABLE_THINKING=1 (fallback B).
  //
  // buildProviderOptions/sanitizeHistory inherit reliable no-op defaults.
}

/**
 * Local Ollama models are heterogeneous; some emit clean tool JSON, some
 * don't. Treat conservatively until per-checkpoint capability detection
 * is added (Phase 24 candidate).
 */
class OllamaProviderCapabilities extends ReliableProviderCapabilities {
  override supportsResponseTool(taskType: string): boolean {
    if (taskType === "general") return false;
    return true;
  }
  override consoleSignupURL(): string {
    return consoleUrlFor("ollama");
  }
}

/**
 * Z.ai — defaults are reliable; only the console URL differs.
 */
/**
 * Z.ai — the coding endpoint (`/api/coding/paas/v4`) force-enables thinking
 * server-side for the legacy models measured below, which had no declared
 * reasoning-effort knob. Current catalog-supported models also inherit effort
 * serialization; unsupported rows continue to omit it. Two
 * consequences, both measured live on 2026-07-27:
 *
 *   - time-to-first-byte is **10–11 s** (glm-4.7 and glm-4.5-air; full response
 *     17–30 s), because nothing is emitted until the CoT finishes.
 *   - sending `thinking: {type:"disabled"}` drops TTFT to **1.2–2.1 s** and the
 *     whole response to the same, an ~8× cut.
 *
 * That gap silently killed the PIL classifier on every z.ai turn: its per-attempt
 * ceiling is 8 s, so the call aborted before the first byte (`parts={start,abort}`,
 * zero deltas) → intent-detection FAIL → all six PIL layers skipped, and the FLOW
 * complexity assessor left with no depth. Deterministic, not flaky.
 *
 * So honor `minimizeReasoning` here: a format-only call gets thinking switched
 * off rather than waiting out a CoT whose content is thrown away. Normal turns
 * (no flag) keep thinking — that is where GLM's reasoning actually earns its keep.
 */
class ZaiProviderCapabilities extends CompatibleEffortProviderCapabilities {
  override consoleSignupURL(): string {
    return consoleUrlFor("zai");
  }

  override buildProviderOptions(ctx: BuildProviderOptionsCtx): Record<string, unknown> | undefined {
    const effort = super.buildProviderOptions(ctx);
    if (ctx.minimizeReasoning && ctx.model?.thinkingType !== "forced") {
      return mergeProviderOptions(effort, { zai: { thinking: { type: "disabled" } } });
    }
    return effort;
  }
}

/**
 * OpenCode Go — reliable defaults plus its documented session header.
 */
class OpenCodeGoProviderCapabilities extends CompatibleEffortProviderCapabilities {
  override consoleSignupURL(): string {
    return consoleUrlFor("opencode-go");
  }
  /**
   * "Send a stable session ID in `x-opencode-session` for each conversation so
   * we can optimize routing and prompt caching." — https://opencode.ai/docs/go.md
   */
  override cacheAffinity(ctx: CacheAffinityCtx): CacheAffinity | undefined {
    return headerAffinity("x-opencode-session", ctx.sessionKey);
  }
}

/**
 * StepFun uses the standard OpenAI-compatible Chat Completions contract, with
 * one measured quirk: whenever a request carries no tool schemas but the message
 * history still contains prior tool usage, `step-3.7-flash` / `step-3.5-flash`
 * emit their native `<tool_call>…</tool_call>` markup as plain-text content,
 * with `finish_reason: "stop"` and `tool_calls: false` (measured 2026-09-04,
 * 5 of 6 request shapes including the forced-finalize shape — see
 * SELF-IMPROVEMENT-PLAN §4.1). `tool_choice` and prompt instructions were both
 * measured inert, so the only working mitigation is the output guard in
 * `src/providers/tool-markup-guard.ts`, armed by the flag below.
 *
 * Provider-wide by default because every StepFun model measured so far leaks;
 * `the model catalog API` can set `emits_native_tool_call_markup: false` per model to
 * disarm it once StepFun ships a fix, without touching this file.
 *
 * Reasoning control: StepFun documents `reasoning_effort` low/medium/high for
 * its reasoning models and NO way to switch thinking off. The inherited
 * catalog-gated effort path is therefore the whole knob — `minimizeReasoning`
 * maps to `"low"`. Probed live 2026-11-05 on `/step_plan/v1` against
 * step-3.7-flash: `low` is applied (prompt_tokens 471 -> 476, mean completion
 * 990 -> 740 tokens over 4 samples each); `reasoning_effort:"none"`,
 * `thinking:{type:"disabled"}` and `enable_thinking:false` are accepted with
 * HTTP 200 but ignored (prompt_tokens unchanged, reasoning still emitted), so
 * none of them is sent.
 */
class StepFunProviderCapabilities extends CompatibleEffortProviderCapabilities {
  override consoleSignupURL(): string {
    return consoleUrlFor("stepfun");
  }
  override emitsNativeToolCallMarkup(model: ModelInfo | undefined): boolean {
    return model?.emitsNativeToolCallMarkup !== false;
  }
}

const CAPABILITIES: Record<ProviderId, ProviderCapabilities> = {
  anthropic: new AnthropicProviderCapabilities(),
  openai: new OpenAIProviderCapabilities(),
  xai: new XAIProviderCapabilities(),
  deepseek: new DeepSeekProviderCapabilities(),
  ollama: new OllamaProviderCapabilities(),
  zai: new ZaiProviderCapabilities(),
  "opencode-go": new OpenCodeGoProviderCapabilities(),
  stepfun: new StepFunProviderCapabilities(),
};

/**
 * Singleton resolver — returns the capability instance for a given
 * provider id. Falls back to the reliable defaults when the id is
 * unknown so new providers don't accidentally inherit a quirk override.
 */
export function getProviderCapabilities(providerId: ProviderId | string): ProviderCapabilities {
  return CAPABILITIES[providerId as ProviderId] ?? new ReliableProviderCapabilities();
}

/**
 * Per-namespace SHALLOW merge of two providerOptions bags.
 *
 * The base already carries factory-level defaults folded into the provider
 * namespace (e.g. OAuth `store:false`); the overlay only overrides specific keys
 * (`reasoningEffort`, `thinking`) inside that same namespace, so a top-level
 * spread — which would replace the whole namespace object — loses the defaults.
 */
export function mergeProviderOptions(
  base: Record<string, unknown> | undefined,
  overlay: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!overlay) return base;
  if (!base) return overlay;
  const out: Record<string, unknown> = { ...base };
  for (const [ns, val] of Object.entries(overlay)) {
    const baseNs = (base[ns] as Record<string, unknown> | undefined) ?? {};
    out[ns] = { ...baseNs, ...(val as Record<string, unknown>) };
  }
  return out;
}

/**
 * providerOptions for a THROWAWAY format-only call — a session title, a PIL
 * classify verdict: output is a fixed short shape, so chain-of-thought buys
 * nothing and costs the call its whole latency budget.
 *
 * Asks for the cheapest effort the provider EXPOSES *and* — via
 * `minimizeReasoning` — for forced server-side thinking to be turned OFF.
 * Providers with nothing to say return undefined and the merge is a no-op, so
 * this is always safe to call.
 *
 * Deliberately NOT gated on the catalog `reasoning` flag: every z.ai model emits
 * `reasoning_content` on the coding endpoint while six were catalogued as
 * `reasoning:false`, so gating on the flag would make the saving depend on the
 * very field that was wrong. Measured on glm-4.7: a session title cost 1357
 * output tokens with forced thinking on (session 1096fc59144c, usage_event 196)
 * against a `maxOutputTokens: 64` request.
 */
export function minimalReasoningProviderOptions(runtime: {
  modelInfo?: ModelInfo;
  providerOptions?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const model = runtime.modelInfo;
  if (!model?.provider) return runtime.providerOptions;
  const cheapest = getProviderCapabilities(model.provider).buildProviderOptions({
    model,
    minimizeReasoning: true,
    ...(model.supportsReasoningEffort ? { reasoningEffort: "low" as const } : {}),
  });
  return mergeProviderOptions(runtime.providerOptions, cheapest);
}

/**
 * Resolve the temperature to send for a given (provider, model), or `undefined`
 * to omit the field entirely.
 *
 * Two provider quirks are handled here so no call site has to hardcode a
 * temperature and silently break on a picky upstream:
 *   1. Reasoning models — `acceptsParam("temperature")` returns false; they
 *      ignore (OpenAI Responses) or reject temperature. We omit it.
 *   2. Fixed-temperature models — some upstreams (e.g. Moonshot/Kimi via
 *      opencode-go) reject any value other than a single allowed one with
 *      "invalid temperature: only 1 is allowed for this model". `the model catalog API`
 *      pins `fixed_temperature` for those; we send exactly that value instead
 *      of the caller's desired temperature.
 *
 * Every request that sets a temperature MUST go through this helper — inlining
 * `temperature: 0.7` is what caused the council clarification/spec calls to
 * fail wholesale on a Kimi session (see src/council/llm.ts).
 */
export function resolveTemperature(
  providerId: ProviderId | string,
  model: ModelInfo | undefined,
  desired: number,
): number | undefined {
  const caps = getProviderCapabilities(providerId);
  if (!caps.acceptsParam("temperature", model)) return undefined;
  if (typeof model?.fixedTemperature === "number") return model.fixedTemperature;
  return desired;
}

/**
 * Output budget for a REASONING model whose catalog entry declares no ceiling
 * (`max_output_tokens: 0` — the "not published" sentinel; `step-3.7-flash` is
 * the only reasoning model that carries it, and its own catalog description
 * says the limit is unpublished).
 *
 * This is a DECLARED default, deliberately not a silent one: a model that lands
 * here is visibly using a documented fallback rather than inheriting a caller's
 * visible-output number that thinking would eat. The real fix for any model
 * that reaches this constant is to publish the vendor's ceiling in
 * `the model catalog API`, after which nothing consults this value for that model.
 *
 * Set to the ceiling StepFun publishes for its other two reasoning text models
 * (`step-3.5-flash`, `step-3.5-flash-2603` — both 8192), i.e. the most
 * conservative same-vendor evidence available for the one model that needs it.
 */
export const DEFAULT_REASONING_OUTPUT_BUDGET_TOKENS = 8192;

/**
 * Resolve the `maxOutputTokens` value to send for a given (provider, model),
 * or `undefined` to omit the field entirely.
 *
 * WHY THIS EXISTS. A caller's number is a *visible-output* budget ("give me a
 * ~1KB JSON spec"). On a reasoning model the provider's `max_tokens` does not
 * bound visible output — it bounds **thinking + visible output together**, and
 * thinking is emitted FIRST. Measured live against StepFun on 2026-09-05 with
 * the council's own spec-synthesis prompt at the hardcoded `maxTokens: 1024`:
 *
 *     finish_reason: "length"   content: 0 chars
 *     reasoning_content: 5134 chars   completion_tokens: 1024 (== the cap)
 *     completion_tokens_details.reasoning_tokens: 0
 *
 * The entire budget went into the thinking block, the visible answer never
 * started, and — because the provider reports `reasoning_tokens: 0` — nothing
 * in the usage payload says so. Downstream, `stripThinkBlocks` returned `""`
 * and the council's fallback chain read it as `empty-completion`, walking every
 * candidate model and failing `/ideal` spec synthesis outright.
 *
 * A client CANNOT predict how long a model will think, and StepFun exposes no
 * way to turn thinking off (`reasoning_effort: "low"` only shortens it). So the only budget that guarantees
 * the visible answer gets a chance to be emitted is the model's own declared
 * maximum. `max_tokens` is a CEILING, not a reservation — unused tokens are
 * never billed — so raising it costs nothing when the model stops early, while
 * any value below the ceiling re-introduces a silent total failure as soon as a
 * prompt grows. Non-reasoning models keep the caller's number exactly.
 *
 * This is the same class of bug as the hardcoded council temperatures that
 * broke Kimi (see `resolveTemperature` above): a literal at the call site
 * bypassing a per-model fact the catalog already declares. Every request that
 * sets an output budget MUST go through this helper (or its runtime-flavored
 * wrapper `resolveMaxOutputTokensParam`) rather than inlining a number.
 */
export function resolveMaxOutputTokens(
  providerId: ProviderId | string,
  model: ModelInfo | undefined,
  desiredVisible: number,
): number | undefined {
  const caps = getProviderCapabilities(providerId);
  if (!caps.acceptsParam("maxOutputTokens", model)) return undefined;
  // Non-reasoning model: `max_tokens` bounds visible output only, so the
  // caller's number means what it says.
  if (model?.reasoning !== true) return desiredVisible;
  const ceiling = model.maxOutputTokens ?? DEFAULT_REASONING_OUTPUT_BUDGET_TOKENS;
  // Never shrink a caller that already asked for more than the declared
  // ceiling — that is the caller's explicit intent, and the provider clamps or
  // rejects on its own terms.
  return Math.max(desiredVisible, ceiling);
}
