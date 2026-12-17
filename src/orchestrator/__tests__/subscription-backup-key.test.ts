/**
 * F0 round 1 (I1) — with a subscription login, the fallback backup key comes
 * ONLY from the policy-checked store. A key the Agent merely HOLDS (e.g. the
 * ambient MUONROI_API_KEY the Telegram Agent used to be built with) must never
 * become the silent subscription-fallback backup. Fixtures only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { setKeyForProvider } from "../../providers/keychain.js";
import { __resetProviderFactoryRegistry } from "../../providers/runtime.js";
import { closeDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

const OAUTH_BASE = "https://oauth.example.invalid/backend/codex";
const AMBIENT_HELD_KEY = `sk-ambient-held-${"a".repeat(24)}`;
const STORED_KEY = `sk-cli-stored-${"s".repeat(24)}`;

vi.mock("../../providers/auth/registry.js", () => ({
  listOAuthProviderIds: async () => ["openai"],
  getOAuthProviderConfig: async (id: string) =>
    id === "openai"
      ? {
          loadTokensWithRefresh: async () => ({ accessToken: "fixture-access" }),
          provider: { authHeaders: () => ({ Authorization: "Bearer fixture-access" }) },
          baseURL: OAUTH_BASE,
          defaultProviderOptions: { store: false, instructions: "Fixture" },
        }
      : undefined,
}));

let home: string;
let cwd: string;
let agent: Agent | undefined;
let authorizations: Array<{ url: string; authorization: string | null }>;

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-backup-key-"));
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
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    authorizations.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    // Every call fails with an authentication error: the shape that triggers the backup switch.
    return Response.json({ error: { message: "fixture auth failure", code: "invalid_api_key" } }, { status: 401 });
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

async function callOnSubscriptionFailure(held: string): Promise<void> {
  const modelId = getTestModelForProvider("openai", "fast");
  agent = new Agent(held, undefined, modelId, 1, { persistSession: false, permissionMode: "safe" });
  await (agent as unknown as { _initOAuthProvider(): Promise<void> })._initOAuthProvider();
  await agent
    .getProvider()(modelId)
    .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }] })
    .catch(() => undefined);
}

describe("subscription fallback backup key (F0 I1)", () => {
  it("a held key is NOT used as the backup when a subscription login exists", async () => {
    await callOnSubscriptionFailure(AMBIENT_HELD_KEY);
    expect(authorizations.length).toBeGreaterThan(0);
    expect(authorizations[0].url).toContain(OAUTH_BASE);
    expect(authorizations.some((r) => r.authorization === `Bearer ${AMBIENT_HELD_KEY}`)).toBe(false);
    expect(authorizations.every((r) => r.url.includes(OAUTH_BASE))).toBe(true);
  }, 30_000);

  it("a CLI-stored key (explicit opt-in) is still the backup", async () => {
    await setKeyForProvider("openai", STORED_KEY);
    await callOnSubscriptionFailure(AMBIENT_HELD_KEY);
    expect(authorizations.some((r) => r.authorization === `Bearer ${STORED_KEY}`)).toBe(true);
    expect(authorizations.some((r) => r.authorization === `Bearer ${AMBIENT_HELD_KEY}`)).toBe(false);
  }, 30_000);
});
