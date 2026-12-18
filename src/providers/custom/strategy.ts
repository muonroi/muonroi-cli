import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { getProviderCapabilities, type ProviderCapabilities } from "../capabilities.js";
import type { ProviderFactory, ResolvedModelRuntime } from "../runtime.js";
import { BaseProviderStrategy, type CreateFactoryOpts, type ResolveModelOpts } from "../strategies/base.strategy.js";
import type { ProviderId } from "../types.js";
import type { CustomProviderConfig } from "./config.js";
import { loadKeyForCustomProvider } from "./keys.js";

/**
 * Strategy for a user-declared provider. One class, three wire protocols (cfg.protocol).
 *
 * Capabilities are the reliable defaults: an unknown id carries no quirk overrides, so a
 * custom endpoint never inherits an official provider's behaviour.
 */
export class CustomProviderStrategy extends BaseProviderStrategy {
  // The ProviderId union only lists built-ins; a configured custom name is a runtime-checked string.
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;

  constructor(private readonly cfg: CustomProviderConfig) {
    super();
    this.id = cfg.name as ProviderId;
    this.capabilities = getProviderCapabilities(cfg.name);
  }

  createFactory(opts: CreateFactoryOpts): ProviderFactory {
    // Resolve the key BEFORE building any SDK client: @ai-sdk/openai and @ai-sdk/anthropic fall back to
    // OPENAI_API_KEY / ANTHROPIC_API_KEY when given `apiKey: undefined`, which would ship an official key
    // to a third-party host.
    const apiKey = opts.apiKey || loadKeyForCustomProvider(this.cfg);
    const { baseURL, protocol, name } = this.cfg;
    const headers = opts.headers;

    if (protocol === "anthropic") {
      // The Anthropic SDK appends /messages only; the configured baseURL must carry its own /v1.
      const p = createAnthropic({ apiKey, baseURL, headers });
      const factory: ProviderFactory = (modelId: string) => p(modelId);
      return factory;
    }

    if (protocol === "openai-responses") {
      // No `defaultProviderOptions { store: true }`: that is an OpenAI-dashboard policy, not for a third-party host.
      const p = createOpenAI({ apiKey, baseURL, headers });
      const factory: ProviderFactory = (modelId: string) => p.responses(modelId);
      factory.responses = (modelId: string) => p.responses(modelId);
      return factory;
    }

    const p = createOpenAICompatible({
      name,
      baseURL,
      apiKey,
      headers,
      // Ask for the usage chunk so custom-provider spend is metered like any other.
      includeUsage: true,
      // Most gateways understand response_format json_object but not json_schema.
      supportsStructuredOutputs: false,
    });
    const factory: ProviderFactory = (modelId: string) => p(modelId);
    return factory;
  }

  /**
   * Strip exactly `<name>/` for the wire (the endpoint knows `kimi-k2`, not `kimi/kimi-k2`) but keep
   * the catalog id on the result so usage attribution is unchanged.
   */
  override resolve(opts: ResolveModelOpts): ResolvedModelRuntime {
    const prefix = `${this.cfg.name}/`;
    const wire = opts.modelId.startsWith(prefix) ? opts.modelId.slice(prefix.length) : opts.modelId;
    return { ...super.resolve({ ...opts, modelId: wire }), modelId: opts.modelId };
  }
}
