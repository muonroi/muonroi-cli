/**
 * F0 I1 — an OAuth-capable provider (openai) WITHOUT a subscription login must
 * take the API-key path on a TUI provider switch. The OAuth branch used to run
 * for "no token + empty key" too, building a keyless factory (and registering it
 * in the provider-factory registry, where the council reuses it), so a user with
 * only a CLI-stored OpenAI key hit ProviderKeyMissingError after F0.
 * Also covers the Telegram "oauth" sentinel never reaching the wire. Fixtures only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { setKeyForProvider } from "../../providers/keychain.js";
import { __resetProviderFactoryRegistry, factoryForModel } from "../../providers/runtime.js";
import { closeDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

const STORED_KEY = `sk-cli-stored-${"s".repeat(24)}`;

vi.mock("../../providers/auth/registry.js", () => ({
  listOAuthProviderIds: async () => ["openai"],
  getOAuthProviderConfig: async () => ({ loadTokensWithRefresh: async () => null, provider: {} }),
}));

let home: string;
let cwd: string;
let agent: Agent | undefined;
let authorizations: string[];

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-switch-nologin-"));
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
  __resetProviderFactoryRegistry();
  authorizations = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    authorizations.push(String(new Headers(init?.headers).get("authorization")));
    return Response.json({ error: { message: "fixture", code: "invalid_api_key" } }, { status: 401 });
  });
});

afterEach(async () => {
  await agent?.cleanup();
  agent = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetProviderFactoryRegistry();
  closeDatabase();
  process.chdir(cwd);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

type Internals = { apiKey: string | null; provider: unknown; _initOAuthProvider(): Promise<void> };
const internals = (a: Agent) => a as unknown as Internals;
const ping = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "ping" }] }] };

describe("OAuth-capable provider without a subscription login", () => {
  it("provider switch to openai uses the CLI-stored key, not a keyless factory", async () => {
    await setKeyForProvider("openai", STORED_KEY);
    const startModel = getTestModelForProvider("deepseek", "fast");
    const openaiModel = getTestModelForProvider("openai", "fast");
    agent = new Agent(`sk-other-provider-${"d".repeat(24)}`, undefined, startModel, 1, {
      persistSession: false,
      permissionMode: "safe",
    });
    agent.setModel(openaiModel);
    await internals(agent)._initOAuthProvider();

    expect(internals(agent).apiKey).toBe(STORED_KEY);
    // The council reuses the REGISTERED factory (ensureCouncilFactory skips when one
    // exists): it must carry the key, not be the keyless one that throws.
    const councilFactory = factoryForModel(openaiModel);
    expect(() => councilFactory(openaiModel)).not.toThrow();
    await councilFactory(openaiModel)
      .doGenerate(ping)
      .catch(() => undefined);
    await agent
      .getProvider()(openaiModel)
      .doGenerate(ping)
      .catch(() => undefined);
    expect(authorizations).toEqual([`Bearer ${STORED_KEY}`, `Bearer ${STORED_KEY}`]);
  }, 30_000);

  it("the Telegram 'oauth' sentinel with no login and no stored key leaves no provider (never Bearer oauth)", async () => {
    const openaiModel = getTestModelForProvider("openai", "fast");
    agent = new Agent("oauth", undefined, openaiModel, 1, { persistSession: false, permissionMode: "safe" });
    await internals(agent)._initOAuthProvider();
    expect(internals(agent).provider).toBeNull();
    expect(agent.hasApiKey()).toBe(false);
    expect(() => agent?.getProvider()).toThrow(/API key required/);
    expect(authorizations).toEqual([]);
  }, 30_000);
});
