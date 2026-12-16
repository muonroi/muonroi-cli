// Loopback catalog for Vitest and the real TUI children it starts. No production
// entry imports this file. Supply only the contracts pinned by the test suites.
import { once } from "node:events";
import { createServer } from "node:http";

const roles = ["leader", "implement", "verify", "research"];
const text = { input: ["text"], output: ["text"] };
const vision = { input: ["text", "image"], output: ["text"] };
const rate_limits = { concurrency: 5, requests_per_minute: 100, tokens_per_minute: 500000 };
const longContext = { input_token_threshold: 272000, input_multiplier: 2, output_multiplier: 1.5 };

function providerRows(provider: string, defaults: Record<string, unknown> = {}) {
  return (id: string, tier: string, price: number[], fields: Record<string, unknown> = {}) => ({
    id,
    name: id,
    provider,
    tier,
    description: "test fixture",
    context_window: 128000,
    max_output_tokens: 8192,
    input_price_per_million: price[0] ?? 0,
    output_price_per_million: price[1] ?? 0,
    cached_input_price_per_million: price[2],
    cache_write_price_per_million: price[3],
    reasoning: true,
    supports_effort: false,
    supports_vision: false,
    modalities: text,
    native_web_research: false,
    roles,
    ...defaults,
    ...fields,
  });
}

const web = { native_web_research: true, web_research_kind: "web-tool" };
const multimedia = { supports_vision: true, modalities: vision };
const deep = providerRows("deepseek", { thinking_type: "enabled" });
const step = providerRows("stepfun", {
  ...multimedia,
  supports_effort: true,
  thinking_type: "enabled",
  default_reasoning_effort: "medium",
  rate_limits,
});
const media = providerRows("stepfun", {
  context_window: 0,
  max_output_tokens: 0,
  reasoning: false,
  tier_routing: false,
  roles: [],
  rate_limits,
});
const gpt = providerRows("openai", {
  ...web,
  ...multimedia,
  supports_effort: true,
  context_window: 1050000,
  max_output_tokens: 128000,
  tier_routing: true,
  long_context_pricing: longContext,
});
const oauth = providerRows("openai", {
  ...web,
  supports_effort: true,
  tier_routing: false,
  context_window: 256000,
  max_output_tokens: 32000,
});
const grok = providerRows("xai", { ...web, web_research_kind: "web-search", max_output_tokens: 65536 });
const glm = providerRows("zai", web);
const go = providerRows("opencode-go");
const claude = providerRows("anthropic", {
  ...web,
  ...multimedia,
  web_research_kind: "web-search",
  context_window: 1000000,
  max_output_tokens: 128000,
  supports_effort: true,
  thinking_type: "adaptive",
});
const audioChat = { input: ["text", "audio"], output: ["text", "audio"] };
const asr = { modalities: { input: ["audio"], output: ["text"] }, pricing_unit: "per_hour" };
const flashVision = { provider: "zai", model_id: "glm-4.6v-flash" };

const fixture = {
  version: "1.0",
  updated_at: "2026-12-16",
  models: [
    deep("deepseek-v4-flash", "fast", [0.27, 1.1, 0.027], {
      name: "DeepSeek V4 Flash (native)",
      aliases: ["deepseek-flash-native"],
      max_output_tokens: 8000,
      roles: ["research", "implement", "verify"],
    }),
    deep("deepseek-v4-pro", "premium", [0.55, 2.19, 0.055], {
      aliases: ["deepseek-pro-native"],
      max_output_tokens: 16000,
    }),
    step("step-3.7-flash", "balanced", [0.2, 1.15, 0.04], {
      routing_tiers: ["fast"],
      context_window: 256000,
      max_output_tokens: 0,
    }),
    step("step-5-preview", "premium", [1, 2.7, 0.05], { context_window: 1000000, max_output_tokens: 64000 }),
    media("stepaudio-2.5-chat", "balanced", [1.5, 3.5, 0.3], { modalities: audioChat }),
    media("stepaudio-2.5-realtime", "balanced", [1.5, 10, 0.3], { modalities: audioChat }),
    media("stepaudio-2.5-tts", "fast", [], {
      modalities: { input: ["text"], output: ["audio"] },
      pricing_unit: "per_10000_characters",
      unit_price: 0.85,
    }),
    media("stepaudio-2.5-asr", "fast", [], { ...asr, unit_price: 0.022 }),
    media("stepaudio-2.5-asr-stream", "fast", [], { ...asr, unit_price: 0.18 }),
    media("step-image-edit-2", "balanced", [], {
      modalities: { input: ["image"], output: ["image"] },
      pricing_unit: "per_image",
      unit_price: 0.003,
    }),
    gpt("gpt-6.1-sol", "balanced", [2, 10, 0.1, 2.5]),
    gpt("gpt-6.3-astra", "premium", [8, 40, 0.4, 10], {
      modalities: { input: ["text", "image", "audio"], output: ["text"] },
    }),
    gpt("gpt-6-astra", "premium", [10, 50, 1, 12.5]),
    gpt("gpt-6-luna", "fast", [0.1, 0.5, 0.01, 0.125]),
    gpt("gpt-6-sol", "balanced", [2, 10, 0.2, 2.5], { tier_routing: false }),
    oauth("gpt-5.5", "premium", [], { aliases: ["gpt-5.5-oauth"] }),
    oauth("gpt-5.4", "balanced", [], { aliases: ["gpt-5.4-oauth"] }),
    oauth("gpt-5.4-mini", "fast", [], { aliases: ["gpt-5.4-mini-oauth"] }),
    grok("grok-4.5", "premium", [2, 6, 0.5], {
      ...multimedia,
      context_window: 500000,
      supports_effort: true,
      aliases: ["grok-4.5-latest", "grok-latest", "grok-4"],
    }),
    grok("grok-composer-2.5-fast", "balanced", [3, 15], {
      reasoning: false,
      context_window: 200000,
      aliases: ["composer-2.5", "composer-2.5-fast", "composer", "grok-composer-2.5", "grok-build-0.1"],
    }),
    glm("glm-4.6v-flash", "fast", [0.3, 0.9], {
      ...multimedia,
      tier_routing: false,
      roles: [],
      aliases: ["glm-4.6v-flashx"],
    }),
    glm("glm-4.7-flash", "fast", [], {
      tier_routing: false,
      aliases: ["glm-4-flash", "glm-4-flashx", "glm-4.7-flashx"],
    }),
    glm("glm-4.5-air", "fast", [0.2, 1.1], { tier_routing: false }),
    glm("glm-4.7", "balanced", [0.6, 2.2], {
      context_window: 203000,
      max_output_tokens: 16000,
      routing_tiers: ["fast"],
    }),
    glm("glm-5-turbo", "balanced", [0.1, 0.3]),
    glm("glm-5v-turbo", "balanced", [0.3, 0.9], { ...multimedia, tier_routing: false }),
    glm("glm-5.2", "premium", [1.4, 4.4], {
      ...multimedia,
      context_window: 1000000,
      max_output_tokens: 131072,
      supports_effort: true,
      aliases: ["glm-5.2[1m]"],
    }),
    glm("glm-5.1", "premium", [1.4, 4.4], { tier_routing: false, supports_effort: true }),
    go("opencode/kimi-k2.7-code", "balanced", [], {
      reasoning: false,
      fixed_temperature: 1,
      aliases: ["kimi-k2.7-code-go"],
    }),
    go("opencode/glm-5.2", "premium", [], {
      supports_effort: true,
      context_window: 1000000,
      max_output_tokens: 131072,
      aliases: ["glm-5.2-go"],
    }),
    go("opencode/glm-5.1", "premium", [], { supports_effort: true, aliases: ["glm-5.1-go"] }),
    go("opencode/deepseek-v4-flash", "fast", [], { aliases: ["deepseek-v4-flash-go"] }),
    claude("claude-opus-5-5", "premium", [4, 20, 0.2, 5], { aliases: ["opus", "opus-5.5"] }),
    claude("claude-fable-5-1", "premium", [10, 50, 0.25, 12.5], { aliases: ["fable", "fable-5.1"] }),
    claude("claude-sonnet-5-5", "balanced", [2, 10, 0.1, 2.5], { aliases: ["sonnet", "sonnet-5.5"] }),
    claude("claude-haiku-5-5", "fast", [0.1, 0.5, 0.01, 0.125], {
      aliases: ["haiku", "haiku-5.5"],
      long_context_pricing: { input_token_threshold: 100000, input_multiplier: 5, output_multiplier: 5 },
    }),
    claude("claude-fable-5", "premium", [10, 50, 1], { tier_routing: false, supports_effort: false }),
    claude("claude-opus-5", "premium", [5, 25, 0.5], { tier_routing: false }),
    claude("claude-sonnet-5", "balanced", [2, 10, 0.2], { tier_routing: false }),
    claude("claude-haiku-4-5-20251001", "fast", [1, 5, 0.1], {
      tier_routing: false,
      supports_effort: false,
      aliases: ["claude-haiku-4-5", "haiku-4.5"],
    }),
  ],
  routing: {
    switch_provider_order: ["deepseek", "zai", "opencode-go", "xai", "anthropic"],
    council: {
      prefer_multi_provider: true,
      participants: [
        { role: "implement", provider: "deepseek", tier: "balanced", model_id: "deepseek-v4-flash" },
        { role: "verify", provider: "zai", tier: "premium", model_id: "glm-5.2" },
        { role: "research", provider: "opencode-go", tier: "balanced", model_id: "opencode/kimi-k2.7-code" },
      ],
    },
    vision_proxy: {
      default: flashVision,
      ocr: flashVision,
      design: { provider: "zai", model_id: "glm-5.2" },
      fallback_chain: [
        { provider: "xai", model_id: "grok-4.5" },
        { provider: "zai", model_id: "glm-5.2" },
        {
          provider: "siliconflow",
          model_id: "Qwen/Qwen3-VL-32B-Instruct",
          api_base: "https://api.siliconflow.com/v1",
          api_key_env: "SILICONFLOW_API_KEY",
        },
        { provider: "anthropic", model_id: "claude-sonnet-5-5" },
      ],
    },
  },
  provider_policies: {
    zai: {
      peak_hour: {
        source_url: "https://docs.z.ai/devpack/overview",
        timezone: "Asia/Shanghai",
        start_hour: 14,
        end_hour: 18,
        sensitive_model_ids: ["glm-5.2", "glm-5-turbo", "glm-5", "glm-5.1", "glm-5v-turbo"],
        fallback_model_id: "glm-4.7",
      },
    },
    deepseek: {
      peak_hour: {
        source_url: "https://api-docs.deepseek.com/quick_start/rate_limit",
        timezone: "Asia/Shanghai",
        policy_basis: "official",
        windows: [
          { start_hour: 9, end_hour: 12 },
          { start_hour: 14, end_hour: 18 },
        ],
        sensitive_model_ids: ["deepseek-v4-pro"],
        fallback_model_id: "deepseek-v4-flash",
      },
    },
  },
};

export default async function setup() {
  const payload = JSON.stringify(fixture);
  const server = createServer((request, response) => {
    if (request.url !== "/api/v1/models") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(payload);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test catalog address");
  const previousUrl = process.env.MUONROI_CATALOG_URL;
  const previousKey = process.env.MUONROI_CATALOG_API_KEY;
  process.env.MUONROI_CATALOG_URL = `http://127.0.0.1:${address.port}/api/v1/models`;
  process.env.MUONROI_CATALOG_API_KEY = "fixture";
  return async () => {
    if (previousUrl === undefined) delete process.env.MUONROI_CATALOG_URL;
    else process.env.MUONROI_CATALOG_URL = previousUrl;
    if (previousKey === undefined) delete process.env.MUONROI_CATALOG_API_KEY;
    else process.env.MUONROI_CATALOG_API_KEY = previousKey;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
}
