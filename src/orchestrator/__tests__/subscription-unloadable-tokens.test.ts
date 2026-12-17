/**
 * F0 round 2 — a subscription login EXISTS (token file present) but its tokens
 * will not load (corrupt / half-written / locked file, or OAuth module failure,
 * modelled here by a registry that yields no tokens). The key the Agent was
 * built with has not been policy-checked, so it must not stay primary. Fixtures only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { __resetProviderFactoryRegistry } from "../../providers/runtime.js";
import { closeDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

const AMBIENT_HELD_KEY = `sk-ambient-held-${"a".repeat(24)}`;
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-unloadable-"));
  cwd = process.cwd();
  fs.mkdirSync(path.join(home, ".muonroi-cli"));
  fs.writeFileSync(path.join(home, ".muonroi-cli", "settings.json"), "{}");
  fs.mkdirSync(path.join(home, "auth"));
  fs.writeFileSync(path.join(home, "auth", "openai.json"), '{"accessToken":"fixture-half');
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

const internals = (a: Agent) => a as unknown as { apiKey: string | null; _initOAuthProvider(): Promise<void> };

describe("login present but tokens unloadable", () => {
  it("a held ambient key stops being primary: it is not what workers inherit, and nothing sends it", async () => {
    const modelId = getTestModelForProvider("openai", "fast");
    agent = new Agent(AMBIENT_HELD_KEY, undefined, modelId, 1, { persistSession: false, permissionMode: "safe" });
    await internals(agent)._initOAuthProvider();
    expect(internals(agent).apiKey).not.toBe(AMBIENT_HELD_KEY);
    expect(agent.hasApiKey()).toBe(true);
    await Promise.resolve()
      .then(() =>
        agent
          ?.getProvider()(modelId)
          .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }] }),
      )
      .catch(() => undefined);
    expect(authorizations.some((a) => a.includes(AMBIENT_HELD_KEY))).toBe(false);
  }, 30_000);

  it("a CLI-stored key (explicit opt-in) replaces the held key", async () => {
    const { setKeyForProvider } = await import("../../providers/keychain.js");
    await setKeyForProvider("openai", STORED_KEY);
    const modelId = getTestModelForProvider("openai", "fast");
    agent = new Agent(AMBIENT_HELD_KEY, undefined, modelId, 1, { persistSession: false, permissionMode: "safe" });
    await internals(agent)._initOAuthProvider();
    expect(internals(agent).apiKey).toBe(STORED_KEY);
  }, 30_000);

  it("with no stored key the turn fails locally and points at re-login, not just 'add an API key'", async () => {
    const modelId = getTestModelForProvider("openai", "fast");
    agent = new Agent(AMBIENT_HELD_KEY, undefined, modelId, 1, { persistSession: false, permissionMode: "safe" });
    await internals(agent)._initOAuthProvider();
    expect(() => agent?.getProvider()).toThrow(/subscription login could not be loaded/);
    expect(() => agent?.getProvider()).toThrow(/muonroi-cli keys login openai/);
    expect(() => agent?.getProvider()).toThrow(/^API key required/);
  }, 30_000);
});
