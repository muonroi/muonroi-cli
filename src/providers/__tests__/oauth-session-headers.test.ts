/**
 * ChatGPT Codex OAuth backend keys its prompt cache on the `session-id` HTTP
 * header, not the body `prompt_cache_key`. These tests pin the wrapper that
 * derives the header from the body key, and the strategy wiring (OAuth only,
 * MUONROI_OAUTH_SESSION_HEADER=0 kill switch).
 */

import { afterEach, describe, expect, test, vi } from "vitest";

const createOpenAIMock = vi.hoisted(() =>
  vi.fn((_settings: unknown) => {
    const p = ((id: string) => ({ kind: "chat", id })) as unknown as Record<string, unknown>;
    p.responses = (id: string) => ({ kind: "resp", id });
    return p;
  }),
);
vi.mock("@ai-sdk/openai", () => ({ createOpenAI: createOpenAIMock }));

import { promptCacheKeyToUuid, withOAuthSessionHeaders } from "../oauth-session-headers.js";
import { OpenAIStrategy } from "../strategies/openai.strategy.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function stubFetch() {
  const calls: Array<{ input: unknown; init: RequestInit | undefined }> = [];
  const base = (async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response("{}");
  }) as unknown as typeof fetch;
  return { base, calls };
}

afterEach(() => {
  delete process.env.MUONROI_OAUTH_SESSION_HEADER;
  createOpenAIMock.mockClear();
});

describe("promptCacheKeyToUuid", () => {
  test("formats a 32-hex key as a UUID", () => {
    expect(promptCacheKeyToUuid("0123456789abcdef0123456789abcdef")).toBe("01234567-89ab-cdef-0123-456789abcdef");
  });

  test("hashes a non-hex key deterministically", () => {
    const a = promptCacheKeyToUuid("session:abc/Thread 7");
    expect(a).toMatch(UUID_RE);
    expect(promptCacheKeyToUuid("session:abc/Thread 7")).toBe(a);
    expect(promptCacheKeyToUuid("session:other")).not.toBe(a);
  });
});

describe("withOAuthSessionHeaders", () => {
  test("adds session-id and thread-id from the body key", async () => {
    const { base, calls } = stubFetch();
    const key = "0123456789abcdef0123456789abcdef";
    await withOAuthSessionHeaders(base)("https://x/responses", {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: JSON.stringify({ model: "m", prompt_cache_key: key }),
    });
    expect(calls).toHaveLength(1);
    const h = new Headers(calls[0].init?.headers);
    expect(h.get("session-id")).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(h.get("thread-id")).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(h.get("authorization")).toBe("Bearer t");
  });

  test("accepts Headers instances and pair arrays", async () => {
    const { base, calls } = stubFetch();
    const body = JSON.stringify({ prompt_cache_key: "k" });
    await withOAuthSessionHeaders(base)("u", { body, headers: new Headers({ a: "1" }) });
    await withOAuthSessionHeaders(base)("u", { body, headers: [["a", "1"]] });
    for (const c of calls) {
      const h = new Headers(c.init?.headers);
      expect(h.get("a")).toBe("1");
      expect(h.get("session-id")).toBe(promptCacheKeyToUuid("k"));
    }
  });

  test("keeps caller-provided session-id", async () => {
    const { base, calls } = stubFetch();
    await withOAuthSessionHeaders(base)("u", {
      headers: { "session-id": "caller-set" },
      body: JSON.stringify({ prompt_cache_key: "k" }),
    });
    const h = new Headers(calls[0].init?.headers);
    expect(h.get("session-id")).toBe("caller-set");
    expect(h.get("thread-id")).toBe(promptCacheKeyToUuid("k"));
  });

  test("passes through when there is no prompt_cache_key", async () => {
    const { base, calls } = stubFetch();
    const init = { method: "POST", body: JSON.stringify({ model: "m" }) };
    await withOAuthSessionHeaders(base)("u", init);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.body).toBe(init.body);
    expect(new Headers(calls[0].init?.headers).has("session-id")).toBe(false);
  });

  test("passes through a non-JSON body", async () => {
    const { base, calls } = stubFetch();
    await withOAuthSessionHeaders(base)("u", { method: "POST", body: "not json {" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.body).toBe("not json {");
    expect(new Headers(calls[0].init?.headers).has("session-id")).toBe(false);
  });

  test("passes through a non-string body and a non-string key", async () => {
    const { base, calls } = stubFetch();
    const bytes = new Uint8Array([1, 2, 3]);
    await withOAuthSessionHeaders(base)("u", { method: "POST", body: bytes });
    await withOAuthSessionHeaders(base)("u", { body: JSON.stringify({ prompt_cache_key: 5 }) });
    await withOAuthSessionHeaders(base)("u");
    expect(calls).toHaveLength(3);
    expect(calls[0].init?.body).toBe(bytes);
    for (const c of calls) expect(new Headers(c.init?.headers).has("session-id")).toBe(false);
  });
});

describe("OpenAIStrategy wiring", () => {
  const oauth = { apiKey: "oauth", headers: { Authorization: "Bearer t" } };
  const fetchArg = () => (createOpenAIMock.mock.calls[0][0] as { fetch?: unknown }).fetch;

  test("installs the wrapper for OAuth", () => {
    new OpenAIStrategy().createFactory(oauth);
    expect(typeof fetchArg()).toBe("function");
  });

  test("does not install it for the API-key path", () => {
    new OpenAIStrategy().createFactory({ apiKey: "test-api-key" });
    expect(fetchArg()).toBeUndefined();
  });

  test("does not install it when MUONROI_OAUTH_SESSION_HEADER=0", () => {
    process.env.MUONROI_OAUTH_SESSION_HEADER = "0";
    new OpenAIStrategy().createFactory(oauth);
    expect(fetchArg()).toBeUndefined();
  });
});
