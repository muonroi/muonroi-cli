/**
 * oauth-init-gaps-characterization.test.ts — pins the `_initOAuthProvider`
 * branches no test reached at b0d48e76 (orchestrator.ts:6147-6311, 63/74
 * statements), before the provider-auth move (Agent split phase 2, cluster D):
 *
 * - a subscription token check that throws is rethrown and re-arms the one-shot
 *   latch, so the next call retries (6179-6180, 6302-6308);
 * - OAuth tokens + the "oauth" sentinel: the held key becomes the stored
 *   policy key, or stays the sentinel when none is stored (6276-6280);
 * - the OAuth factory gets the Agent's base URL only when it is not the
 *   default API base (6228);
 * - a sentinel on a non-OAuth provider with no stored key drops the provider and
 *   the key, so requireProvider fails locally.
 * Fixtures only: no network (fetch is never reached).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { apiBaseFor } from "../../providers/endpoints.js";
import { setKeyForProvider } from "../../providers/keychain.js";
import * as runtime from "../../providers/runtime.js";
import { closeDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

const STORED_KEY = `sk-cli-stored-${"s".repeat(24)}`;

const oauth = vi.hoisted(() => ({
  ids: ["openai"] as string[],
  loadTokens: async (): Promise<{ accessToken: string } | null> => ({ accessToken: "fixture-access" }),
  configCalls: 0,
}));

vi.mock("../../providers/auth/registry.js", () => ({
  listOAuthProviderIds: async () => oauth.ids,
  getOAuthProviderConfig: async (id: string) => {
    oauth.configCalls++;
    return id === "openai"
      ? {
          loadTokensWithRefresh: () => oauth.loadTokens(),
          provider: { authHeaders: () => ({ Authorization: "Bearer fixture-access" }) },
          baseURL: "https://oauth.example.invalid/backend/codex",
          defaultProviderOptions: { store: false, instructions: "Fixture" },
        }
      : undefined;
  },
}));

vi.mock("../../providers/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../providers/runtime.js")>();
  return { ...actual, createProviderFactoryAsync: vi.fn(actual.createProviderFactoryAsync) };
});

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let home: string;
let cwd: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-oauth-gaps-"));
  cwd = process.cwd();
  fs.mkdirSync(path.join(home, ".muonroi-cli"));
  fs.writeFileSync(path.join(home, ".muonroi-cli", "settings.json"), "{}");
  process.chdir(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_AUTH_DIR", path.join(home, "auth"));
  vi.stubEnv("MUONROI_ENV_FILE", path.join(home, ".env"));
  vi.stubEnv("MUONROI_EE_BASE_URL", "http://127.0.0.1:1");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("MUONROI_BACKGROUND_CHILD", "0");
  closeDatabase();
  runtime.__resetProviderFactoryRegistry();
  oauth.ids = ["openai"];
  oauth.loadTokens = async () => ({ accessToken: "fixture-access" });
  oauth.configCalls = 0;
  vi.mocked(runtime.createProviderFactoryAsync).mockClear();
});

afterEach(async () => {
  await agent?.cleanup();
  agent = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  runtime.__resetProviderFactoryRegistry();
  closeDatabase();
  process.chdir(cwd);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function newAgent(key: string, baseURL?: string): AnyAgent {
  agent = new Agent(key, baseURL, getTestModelForProvider("openai", "fast"), 1, {
    persistSession: false,
    permissionMode: "safe",
  });
  return agent;
}

describe("_initOAuthProvider gaps", () => {
  it("a throwing subscription token check is rethrown and re-arms the latch so the next call retries", async () => {
    const a = newAgent("oauth");
    oauth.loadTokens = async () => {
      throw new Error("token file locked");
    };

    await expect(a._initOAuthProvider()).rejects.toThrow("token file locked");
    expect(a._oauthInitDone).toBe(false);
    expect(oauth.configCalls).toBe(1);

    oauth.loadTokens = async () => ({ accessToken: "fixture-access" });
    await a._initOAuthProvider();
    expect(oauth.configCalls).toBeGreaterThan(1);
    expect(a._oauthInitDone).toBe(true);
    expect(a.provider).not.toBeNull();
  });

  it("OAuth tokens with the sentinel held and no stored key keep the sentinel", async () => {
    const a = newAgent("oauth");

    await a._initOAuthProvider();

    expect(a.apiKey).toBe("oauth");
    expect(a.provider).not.toBeNull();
  });

  it("OAuth tokens with the sentinel held adopt the stored policy key", async () => {
    await setKeyForProvider("openai", STORED_KEY);
    const a = newAgent("oauth");

    await a._initOAuthProvider();

    expect(a.apiKey).toBe(STORED_KEY);
    expect(a.provider).not.toBeNull();
  });

  it("the OAuth factory gets a custom base URL, but not the default API base", async () => {
    const custom = "https://proxy.example.invalid/v1";
    await newAgent("oauth", custom)._initOAuthProvider();
    await agent.cleanup();
    runtime.__resetProviderFactoryRegistry();
    await newAgent("oauth", apiBaseFor("anthropic"))._initOAuthProvider();

    const calls = vi.mocked(runtime.createProviderFactoryAsync).mock.calls.filter((c) => c[0] === "openai");
    expect(calls).toHaveLength(2);
    expect(calls[0]![1]).toMatchObject({ baseURL: custom });
    expect(calls[1]![1]).toMatchObject({ baseURL: undefined });
  });

  it("a sentinel on a non-OAuth provider with no stored key drops provider and key; requireProvider fails locally", async () => {
    oauth.ids = [];
    const a = newAgent("oauth");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await a._initOAuthProvider();

    expect(a.provider).toBeNull();
    expect(a.apiKey).toBeNull();
    expect(
      errors.mock.calls.some((c) => String(c[0]).startsWith("[orchestrator] no API key for provider 'openai'")),
    ).toBe(true);
    expect(() => a.requireProvider()).toThrow("API key required. Add an API key to continue.");
  });

  it("api-key auth mode never re-resolves", async () => {
    const a = newAgent("sk-explicit-key-0000000000000000");
    a.authMode = "api-key";

    await a._initOAuthProvider();

    expect(oauth.configCalls).toBe(0);
    expect(a.apiKey).toBe("sk-explicit-key-0000000000000000");
  });
});
