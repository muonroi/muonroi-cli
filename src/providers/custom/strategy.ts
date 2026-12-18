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

  /**
   * The runtime factory. `opts.apiKey` is deliberately IGNORED: the key comes only from `cfg.apiKeyEnv`, so no
   * caller of `getProviderStrategy(name).createFactory(...)` can hand an official key to a third-party host.
   * Resolve the key BEFORE building any SDK client: @ai-sdk/openai and @ai-sdk/anthropic fall back to
   * OPENAI_API_KEY / ANTHROPIC_API_KEY when given `apiKey: undefined`.
   */
  createFactory(opts: CreateFactoryOpts): ProviderFactory {
    return buildCustomFactory(this.cfg, loadKeyForCustomProvider(this.cfg), opts.headers);
  }

  /**
   * A factory for the `/provider add` probe, built with the key being tested (it is not stored yet).
   * Never registered in the provider-factory registry. The only entry point that accepts a caller key.
   */
  static forProbe(cfg: CustomProviderConfig, apiKey: string): ProviderFactory {
    if (!apiKey) throw new Error(`No API key given to probe custom provider '${cfg.name}'`);
    return buildCustomFactory(cfg, apiKey, undefined);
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

/** Build the SDK client for `cfg` with an already-resolved key. One function, three wire protocols. */
function buildCustomFactory(
  cfg: CustomProviderConfig,
  apiKey: string,
  headers: Record<string, string> | undefined,
): ProviderFactory {
  const { baseURL, protocol, name } = cfg;
  // Never follow a redirect: it would forward the custom key to whatever host the gateway names.
  const noRedirectFetch = refuseRedirects();

  if (protocol === "anthropic") {
    // The Anthropic SDK appends /messages only; the configured baseURL must carry its own /v1.
    const p = createAnthropic({ apiKey, baseURL, headers, fetch: noRedirectFetch });
    const factory: ProviderFactory = (modelId: string) => p(modelId);
    return factory;
  }

  if (protocol === "openai-responses") {
    // No `defaultProviderOptions { store: true }`: that is an OpenAI-dashboard policy, not for a third-party host.
    const p = createOpenAI({ apiKey, baseURL, headers, fetch: noRedirectFetch });
    const factory: ProviderFactory = (modelId: string) => p.responses(modelId);
    factory.responses = (modelId: string) => p.responses(modelId);
    return factory;
  }

  const p = createOpenAICompatible({
    name,
    baseURL,
    apiKey,
    headers,
    fetch: noRedirectFetch,
    // Ask for the usage chunk so custom-provider spend is metered like any other.
    includeUsage: true,
    // Most gateways understand response_format json_object but not json_schema.
    supportsStructuredOutputs: false,
  });
  const factory: ProviderFactory = (modelId: string) => p(modelId);
  return factory;
}
