import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { streamText } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { loadUserSettings, saveUserSettings } from "../../../utils/settings.js";
import { loadKeyForProvider } from "../../keychain.js";
import {
  __resetProviderFactoryRegistry,
  createProviderFactory,
  createProviderFactoryAsync,
  resolveModelRuntime,
} from "../../runtime.js";
import { getProviderStrategy } from "../../strategies/registry.js";
import type { ProviderId } from "../../types.js";
import { getCustomProvider } from "../config.js";
import { CustomProviderKeyMissingError, loadKeyForCustomProvider } from "../keys.js";

const { loadCatalog } = await import("../../../models/registry.js");

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

const CALLER_KEY = "caller-official-key";

const sse = (events: Array<{ event?: string; data: unknown }>): string =>
  events.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${JSON.stringify(e.data)}\n\n`).join("");

const CHAT_STREAM = `${sse([
  {
    data: {
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "kimi-k2",
      choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }],
    },
  },
  {
    data: {
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "kimi-k2",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    },
  },
])}data: [DONE]\n\n`;

const RESPONSES_STREAM = sse([
  {
    data: {
      type: "response.created",
      response: { id: "r1", created_at: 1, model: "kimi-k2", service_tier: null },
    },
  },
  {
    data: {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] },
    },
  },
  { data: { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "pong" } },
  {
    data: {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "m1", role: "assistant", status: "completed", content: [] },
    },
  },
  {
    data: {
      type: "response.completed",
      response: {
        incomplete_details: null,
        usage: { input_tokens: 3, output_tokens: 1, input_tokens_details: null, output_tokens_details: null },
        service_tier: null,
      },
    },
  },
]);

const ANTHROPIC_STREAM = sse([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        id: "a1",
        type: "message",
        role: "assistant",
        model: "kimi-k2",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    },
  },
  {
    event: "content_block_start",
    data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  },
  {
    event: "content_block_delta",
    data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } },
  },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
  },
  { event: "message_stop", data: { type: "message_stop" } },
]);

describe("custom provider strategy", () => {
  let server: Server;
  let origin: string;
  const requests: Captured[] = [];
  let reply = CHAT_STREAM;
  let original: UserSettings["customProviders"];

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    original = loadUserSettings().customProviders;
    requests.length = 0;
    __resetProviderFactoryRegistry();
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch (err) {
          // A non-JSON body is recorded as empty; the assertions on it then fail with a readable diff.
          console.error("[strategy.test] request body was not JSON:", err instanceof Error ? err.message : err);
        }
        requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(reply);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/proxy/v1`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    saveUserSettings({ customProviders: original });
    __resetProviderFactoryRegistry();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function configure(protocol: string, extra: Record<string, unknown> = {}) {
    saveUserSettings({
      customProviders: {
        kimi: { protocol, baseURL: origin, apiKeyEnv: "KIMI_PROXY_KEY", models: ["kimi-k2"], ...extra },
      } as unknown as UserSettings["customProviders"],
    });
    await loadCatalog();
  }

  async function drive(): Promise<string> {
    const apiKey = loadKeyForCustomProvider(getCustomProvider("kimi")!);
    createProviderFactory("kimi" as ProviderId, { apiKey });
    const runtime = resolveModelRuntime("kimi/kimi-k2");
    expect(runtime.modelId).toBe("kimi/kimi-k2");
    const result = streamText({ model: runtime.model, prompt: "ping", maxRetries: 0 });
    return await result.text;
  }

  it("openai-chat: posts to /chat/completions with the stripped model id and a Bearer key", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-fake");
    reply = CHAT_STREAM;
    await configure("openai-chat");
    expect(await drive()).toBe("pong");
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe("/proxy/v1/chat/completions");
    expect(requests[0].body.model).toBe("kimi-k2");
    expect(requests[0].headers.authorization).toBe("Bearer sk-kimi-fake");
  });

  it("openai-responses: posts to /responses, stripped model id, no store:true", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-fake");
    reply = RESPONSES_STREAM;
    await configure("openai-responses");
    expect(await drive()).toBe("pong");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("/proxy/v1/responses");
    expect(requests[0].body.model).toBe("kimi-k2");
    expect(requests[0].headers.authorization).toBe("Bearer sk-kimi-fake");
    expect(requests[0].body.store).not.toBe(true);
  });

  it("anthropic: posts to /messages with x-api-key and the stripped model id", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-fake");
    reply = ANTHROPIC_STREAM;
    await configure("anthropic");
    expect(await drive()).toBe("pong");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("/proxy/v1/messages");
    expect(requests[0].body.model).toBe("kimi-k2");
    expect(requests[0].headers["x-api-key"]).toBe("sk-kimi-fake");
  });

  it.each([
    "openai-chat",
    "openai-responses",
    "anthropic",
  ])("%s: refuses a redirect, so the key never reaches the redirect target", async (protocol) => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-fake");
    const other: IncomingMessage["headers"][] = [];
    const target = createServer((req, res) => {
      other.push(req.headers);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(CHAT_STREAM);
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as AddressInfo).port;
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: {} });
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}${req.url}` });
      res.end();
    });
    try {
      await configure(protocol);
      await expect(drive()).rejects.toThrow();
      expect(requests).toHaveLength(1);
      expect(other).toHaveLength(0);
    } finally {
      target.closeAllConnections();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  it("never falls back to an official provider key when the custom env var is unset", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-ambient-fake");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-ambient-fake");
    vi.stubEnv("KIMI_PROXY_KEY", "");
    for (const protocol of ["openai-chat", "openai-responses", "anthropic"]) {
      await configure(protocol);
      expect(() => createProviderFactory("kimi" as ProviderId, {})).toThrow(CustomProviderKeyMissingError);
      expect(() => createProviderFactory("kimi" as ProviderId, {})).toThrow(/KIMI_PROXY_KEY/);
    }
    expect(requests).toHaveLength(0);
  });

  it("ignores a caller key: the custom env key is the only key that reaches the host", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-own");
    reply = CHAT_STREAM;
    await configure("openai-chat");
    for (const build of [
      () => createProviderFactory("kimi" as ProviderId, { apiKey: CALLER_KEY }),
      () => createProviderFactoryAsync("kimi" as ProviderId, { apiKey: CALLER_KEY }),
    ]) {
      requests.length = 0;
      await build();
      const runtime = resolveModelRuntime("kimi/kimi-k2");
      await streamText({ model: runtime.model, prompt: "ping", maxRetries: 0 }).text;
      expect(requests).toHaveLength(1);
      expect(requests[0].headers.authorization).toBe("Bearer sk-kimi-own");
    }
  });

  // Task 6 carry: the strategy itself must ignore a caller key, not only createProviderFactory. Any future
  // `getProviderStrategy(name).createFactory({ apiKey })` caller would otherwise re-open the leak.
  it("strategy.createFactory ignores opts.apiKey: only the custom env key reaches the host", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-own");
    reply = CHAT_STREAM;
    await configure("openai-chat");
    const factory = getProviderStrategy("kimi").createFactory({ apiKey: CALLER_KEY });
    await streamText({ model: factory("kimi-k2"), prompt: "ping", maxRetries: 0 }).text;
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.authorization).toBe("Bearer sk-kimi-own");
  });

  it("forProbe sends exactly the key under test and is the only caller-key entry", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "");
    reply = CHAT_STREAM;
    await configure("openai-chat");
    const { CustomProviderStrategy } = await import("../strategy.js");
    const factory = CustomProviderStrategy.forProbe(getCustomProvider("kimi")!, "sk-probe-candidate");
    await streamText({ model: factory("kimi-k2"), prompt: "ping", maxRetries: 0 }).text;
    expect(requests[0].headers.authorization).toBe("Bearer sk-probe-candidate");
    expect(() => CustomProviderStrategy.forProbe(getCustomProvider("kimi")!, "")).toThrow(/No API key/);
  });

  it("refuses a caller key when the custom env var is unset, sending nothing", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "");
    await configure("openai-chat");
    expect(() => createProviderFactory("kimi" as ProviderId, { apiKey: CALLER_KEY })).toThrow(
      CustomProviderKeyMissingError,
    );
    await expect(createProviderFactoryAsync("kimi" as ProviderId, { apiKey: CALLER_KEY })).rejects.toThrow(
      CustomProviderKeyMissingError,
    );
    expect(requests).toHaveLength(0);
  });

  it("strips exactly the provider prefix once: a model named opencode/x keeps its own prefix on the wire", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "sk-kimi-fake");
    reply = CHAT_STREAM;
    await configure("openai-chat", { models: ["opencode/x"] });
    createProviderFactory("kimi" as ProviderId, {});
    const runtime = resolveModelRuntime("kimi/opencode/x");
    expect(runtime.modelId).toBe("kimi/opencode/x");
    await streamText({ model: runtime.model, prompt: "ping", maxRetries: 0 }).text;
    expect(requests[0].body.model).toBe("opencode/x");
  });

  it("loadKeyForProvider routes a custom name to its own env var, with no length minimum", async () => {
    vi.stubEnv("KIMI_PROXY_KEY", "short");
    await configure("openai-chat");
    await expect(loadKeyForProvider("kimi" as ProviderId)).resolves.toBe("short");
    vi.stubEnv("KIMI_PROXY_KEY", "");
    await expect(loadKeyForProvider("kimi" as ProviderId)).rejects.toThrow(CustomProviderKeyMissingError);
  });

  it("still throws for a provider that is not configured", async () => {
    await configure("openai-chat");
    expect(() => getProviderStrategy("not-configured")).toThrow(/No provider strategy registered/);
    expect(getProviderStrategy("kimi").id).toBe("kimi");
  });
});
