/**
 * Task 4c — provider-agnostic cache affinity.
 *
 * One seam on the capability layer (`cacheAffinity`) says what a provider needs
 * so every call of one session lands on the same prompt cache:
 *   - openai (API key): body `prompt_cache_key` (providerOptions.openai.promptCacheKey)
 *     https://developers.openai.com/api/docs/guides/prompt-caching
 *   - xai: header `x-grok-conv-id`
 *     https://docs.grok.com/developers/advanced-api-usage/prompt-caching/maximizing-cache-hits
 *   - opencode-go: header `x-opencode-session`
 *     https://opencode.ai/docs/go.md
 *   - anthropic / deepseek / zai / stepfun: nothing to send (breakpoints or automatic).
 *
 * Headers are delivered by `resolveModelRuntime`, so every call the resolved
 * model makes carries them without a per-call-site edit.
 */

import { streamText } from "ai";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAnyTestModelForProvider, registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { installMockModel, textOnlyStream } from "../../agent-harness/mock-model.js";
import { getModelInfo, loadCatalog } from "../../models/registry.js";
import type { ModelInfo } from "../../types/index.js";
import { getProviderCapabilities } from "../capabilities.js";
import { computePromptCacheKey, resolveModelRuntime } from "../runtime.js";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

afterEach(() => {
  delete process.env.MUONROI_CACHE_AFFINITY;
  vi.unstubAllGlobals();
});

function catalogModel(provider: string, overrides: Partial<ModelInfo> = {}): ModelInfo {
  const info = getModelInfo(getAnyTestModelForProvider(provider));
  if (!info) throw new Error(`catalog fixture has no ${provider} model`);
  return { ...info, ...overrides };
}

const KEY = computePromptCacheKey("session-4c") as string;

describe("cacheAffinity seam — per provider", () => {
  it("openai: promptCacheKey moves behind the seam with unchanged output (golden)", () => {
    const caps = getProviderCapabilities("openai");
    const model = catalogModel("openai", {
      reasoning: true,
      supportsReasoningEffort: true,
      defaultReasoningEffort: "high",
    });
    expect(caps.cacheAffinity({ sessionKey: KEY, model })).toEqual({
      providerOptions: { openai: { promptCacheKey: KEY } },
    });
    const opts = caps.buildProviderOptions({ model, sessionId: "session-4c" });
    // Golden: same keys, same values, same key order as before Task 4c.
    expect(JSON.stringify(opts)).toBe(
      JSON.stringify({ openai: { forceReasoning: true, reasoningEffort: "high", promptCacheKey: KEY } }),
    );
  });

  it("openai: no headers (the OAuth session-id wrapper stays transport-level)", () => {
    expect(getProviderCapabilities("openai").cacheAffinity({ sessionKey: KEY })?.headers).toBeUndefined();
  });

  it("xai: x-grok-conv-id = the session key", () => {
    expect(getProviderCapabilities("xai").cacheAffinity({ sessionKey: KEY, model: catalogModel("xai") })).toEqual({
      headers: { "x-grok-conv-id": KEY },
    });
  });

  it("opencode-go: x-opencode-session = the session key", () => {
    expect(
      getProviderCapabilities("opencode-go").cacheAffinity({ sessionKey: KEY, model: catalogModel("opencode-go") }),
    ).toEqual({ headers: { "x-opencode-session": KEY } });
  });

  it.each(["anthropic", "deepseek", "zai", "stepfun"])("%s: nothing to send", (provider) => {
    expect(getProviderCapabilities(provider).cacheAffinity({ sessionKey: KEY, model: catalogModel(provider) })).toBe(
      undefined,
    );
  });

  it.each(["openai", "xai", "opencode-go"])("%s: no session key -> undefined", (provider) => {
    expect(getProviderCapabilities(provider).cacheAffinity({ sessionKey: undefined })).toBeUndefined();
  });

  it("kill switch MUONROI_CACHE_AFFINITY=0 drops the xai/opencode-go headers, openai unchanged", () => {
    process.env.MUONROI_CACHE_AFFINITY = "0";
    expect(getProviderCapabilities("xai").cacheAffinity({ sessionKey: KEY })).toBeUndefined();
    expect(getProviderCapabilities("opencode-go").cacheAffinity({ sessionKey: KEY })).toBeUndefined();
    expect(getProviderCapabilities("openai").cacheAffinity({ sessionKey: KEY })).toEqual({
      providerOptions: { openai: { promptCacheKey: KEY } },
    });
  });
});

describe("cache affinity delivery — resolveModelRuntime (mock model)", () => {
  async function headersFor(
    provider: string,
    opts: { sessionId?: string; cacheSessionId?: string },
    callHeaders?: Record<string, string>,
  ) {
    const handle = installMockModel({ fixture: { stream: [textOnlyStream("ok")] } });
    try {
      const runtime = resolveModelRuntime(getAnyTestModelForProvider(provider), opts);
      const result = streamText({
        model: runtime.model,
        prompt: "hi",
        ...(callHeaders ? { headers: callHeaders } : {}),
      });
      await result.consumeStream();
      expect(handle.model.doStreamCalls).toHaveLength(1);
      return (handle.model.doStreamCalls[0].headers ?? {}) as Record<string, string | undefined>;
    } finally {
      handle.uninstall();
    }
  }

  it("xai call carries x-grok-conv-id from the session id", async () => {
    const h = await headersFor("xai", { sessionId: "session-4c" });
    expect(h["x-grok-conv-id"]).toBe(KEY);
  });

  it("opencode-go call carries x-opencode-session from the session id", async () => {
    const h = await headersFor("opencode-go", { sessionId: "session-4c" });
    expect(h["x-opencode-session"]).toBe(KEY);
  });

  it("cacheSessionId (worker seed) wins over the metering sessionId", async () => {
    const h = await headersFor("xai", { sessionId: "metering-session", cacheSessionId: "worker:p:m" });
    expect(h["x-grok-conv-id"]).toBe(computePromptCacheKey("worker:p:m"));
  });

  it("no session -> no affinity header", async () => {
    const h = await headersFor("xai", {});
    expect(h["x-grok-conv-id"]).toBeUndefined();
  });

  it("a caller-supplied header wins", async () => {
    const h = await headersFor("opencode-go", { sessionId: "session-4c" }, { "x-opencode-session": "caller" });
    expect(h["x-opencode-session"]).toBe("caller");
  });

  it("kill switch: no header", async () => {
    process.env.MUONROI_CACHE_AFFINITY = "0";
    const h = await headersFor("xai", { sessionId: "session-4c" });
    expect(h["x-grok-conv-id"]).toBeUndefined();
  });

  it.each(["openai", "anthropic", "deepseek", "zai", "stepfun"])("%s: no affinity header", async (provider) => {
    const h = await headersFor(provider, { sessionId: "session-4c" });
    expect(h["x-grok-conv-id"]).toBeUndefined();
    expect(h["x-opencode-session"]).toBeUndefined();
  });
});

describe("cache affinity delivery — real strategy, stubbed fetch (wire)", () => {
  const SSE = [
    `data: ${JSON.stringify({ id: "c1", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: "c1", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");

  async function wire(provider: string, sessionId: string | undefined) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );
    const runtime = resolveModelRuntime(getAnyTestModelForProvider(provider), { sessionId });
    const result = streamText({ model: runtime.model, prompt: "hi", maxRetries: 0 });
    expect(await result.text).toBe("ok");
    expect(calls).toHaveLength(1);
    return { headers: new Headers(calls[0].init?.headers), body: String(calls[0].init?.body) };
  }

  it.each([
    ["xai", "x-grok-conv-id"],
    ["opencode-go", "x-opencode-session"],
  ])("%s HTTP request carries %s; body is byte-identical to the no-session request", async (provider, header) => {
    const withSession = await wire(provider, "session-4c");
    expect(withSession.headers.get(header)).toBe(KEY);
    const without = await wire(provider, undefined);
    expect(without.headers.has(header)).toBe(false);
    expect(withSession.body).toBe(without.body);
  });
});
