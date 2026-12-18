import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { getProviderCapabilities, type ProviderCapabilities } from "../capabilities.js";
import type { ProviderFactory, ResolvedModelRuntime } from "../runtime.js";
import { BaseProviderStrategy, type CreateFactoryOpts, type ResolveModelOpts } from "../strategies/base.strategy.js";
import type { ProviderId } from "../types.js";
import type { CustomProviderConfig } from "./config.js";
import { loadKeyForCustomProvider } from "./keys.js";
import { refuseRedirects } from "./no-redirect-fetch.js";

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
    // `opts.apiKey` is for an explicit caller only (the `/provider add` probe). The runtime never passes one: see
    // createProviderFactory. Resolve the key BEFORE building any SDK client: @ai-sdk/openai and @ai-sdk/anthropic fall back to
    // OPENAI_API_KEY / ANTHROPIC_API_KEY when given `apiKey: undefined`, which would ship an official key
    // to a third-party host.
    const apiKey = opts.apiKey || loadKeyForCustomProvider(this.cfg);
    const { baseURL, protocol, name } = this.cfg;
    const headers = opts.headers;
    // Never follow a redirect: it would forward the custom key to whatever host the gateway names.
    const fetch = refuseRedirects();

    if (protocol === "anthropic") {
      // The Anthropic SDK appends /messages only; the configured baseURL must carry its own /v1.
      const p = createAnthropic({ apiKey, baseURL, headers, fetch });
      const factory: ProviderFactory = (modelId: string) => p(modelId);
      return factory;
    }

    if (protocol === "openai-responses") {
      // No `defaultProviderOptions { store: true }`: that is an OpenAI-dashboard policy, not for a third-party host.
      const p = createOpenAI({ apiKey, baseURL, headers, fetch });
      const factory: ProviderFactory = (modelId: string) => p.responses(modelId);
      factory.responses = (modelId: string) => p.responses(modelId);
      return factory;
    }

    const p = createOpenAICompatible({
      name,
      baseURL,
      apiKey,
      headers,
      fetch,
      // Ask for the usage chunk so custom-provider spend is metered like any other.
      includeUsage: true,
      // Most gateways understand response_format json_object but not json_schema.
      supportsStructuredOutputs: false,
    });
    const factory: ProviderFactory = (modelId: string) => p(modelId);
    return factory;
  }

  /**
   * Strip exactly `<name>/` once for the wire (the endpoint knows `kimi-k2`, not `kimi/kimi-k2`) and keep the
   * catalog id on the result so usage attribution is unchanged. Deliberately not `super.resolve`: its
   * `toWireModelId` would strip a second, gateway-style `opencode/` prefix from a custom model named `opencode/x`.
   */
  override resolve(opts: ResolveModelOpts): ResolvedModelRuntime {
    const { factory, modelId, modelInfo, reasoningEffort } = opts;
    const prefix = `${this.cfg.name}/`;
    const wire = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
    const model =
      this.capabilities.usesResponsesAPI(modelInfo) && factory.responses ? factory.responses(wire) : factory(wire);
    return {
      model,
      modelId,
      modelInfo,
      providerOptions: this.capabilities.buildProviderOptions({ model: modelInfo, reasoningEffort }),
      unsupportedParams: factory.unsupportedParams,
    };
  }
}
