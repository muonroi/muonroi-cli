/**
 * F0 — subscription is primary; an API key is a secondary path the user opts
 * into. An ambient process/User-scope env key must never drive (or silently
 * back up) a provider that has a subscription login. Fixtures only: no real
 * key, token or .env file is read.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const oauthLoggedIn = new Set<string>();
vi.mock("../auth/registry.js", () => ({
  listOAuthProviderIds: async () => ["openai", "xai"],
}));
vi.mock("../auth/token-store.js", () => ({
  loadTokens: async (p: string) => (oauthLoggedIn.has(p) ? { accessToken: "fixture-token", expiresAt: 0 } : null),
}));

import {
  describeIgnoredAmbientKeys,
  ENV_BY_PROVIDER,
  listIgnoredAmbientKeys,
  listKeySources,
  listStoredProviders,
  loadKeyForProvider,
  ProviderKeyMissingError,
  setKeyForProvider,
} from "../keychain.js";

const FIXTURE_KEY = "fixture-openai-key-0123456789";
const OTHER_FIXTURE_KEY = "different-ambient-key-9876543210";
const DEEPSEEK_FIXTURE_KEY = "fixture-deepseek-key-0123456789";
const XAI_FIXTURE_KEY = "ambient-xai-key-0123456789abc";
let dir: string;
// The developer machine may carry real provider keys: save, clear, restore them
// (names only are touched here; values are never read into assertions or logs).
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ambient-policy-"));
  process.env.MUONROI_ENV_FILE = join(dir, ".env");
  for (const name of Object.values(ENV_BY_PROVIDER)) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  oauthLoggedIn.clear();
});
afterEach(() => {
  delete process.env.MUONROI_ENV_FILE;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("ambient env key vs subscription login", () => {
  it("ignores an ambient key when the provider has a subscription login", async () => {
    oauthLoggedIn.add("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    await expect(loadKeyForProvider("openai")).rejects.toThrow(ProviderKeyMissingError);
    expect(await listStoredProviders()).not.toContain("openai");
  });

  it("reports the ignored key with a notice that never contains the value", async () => {
    oauthLoggedIn.add("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    expect(await listIgnoredAmbientKeys()).toEqual([{ provider: "openai", envName: "OPENAI_API_KEY" }]);
    const lines = await describeIgnoredAmbientKeys();
    expect(lines).toEqual([
      "OPENAI_API_KEY in your environment is ignored; subscription login is primary. Opt in with `muonroi-cli keys set openai`.",
    ]);
    expect(lines.join("\n")).not.toContain(FIXTURE_KEY);
  });

  it("logs the ignored ambient key once per provider, without the value", async () => {
    oauthLoggedIn.add("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    // Fresh module state: the once-per-process latch is module-level.
    vi.resetModules();
    const { logger: freshLogger } = await import("../../utils/logger.js");
    const fresh = await import("../keychain.js");
    const debug = vi.spyOn(freshLogger, "debug").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) await fresh.loadKeyForProvider("openai").catch(() => undefined);
    const ambientLogs = debug.mock.calls.filter((c) => String(c[1]).includes("ambient"));
    expect(ambientLogs).toHaveLength(1);
    expect(JSON.stringify(ambientLogs)).not.toContain(FIXTURE_KEY);
  });

  it("uses a CLI-stored key (explicit opt-in) alongside the subscription login", async () => {
    oauthLoggedIn.add("openai");
    await setKeyForProvider("openai", FIXTURE_KEY);
    expect(await loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    expect(await listIgnoredAmbientKeys()).toEqual([]);
    expect(await listKeySources()).toEqual([{ provider: "openai", source: "cli-store", active: true }]);
  });

  it("still ignores an ambient key that differs from the CLI-stored one", async () => {
    oauthLoggedIn.add("openai");
    writeFileSync(join(dir, ".env"), `OPENAI_API_KEY=${FIXTURE_KEY}\n`);
    process.env.OPENAI_API_KEY = OTHER_FIXTURE_KEY;
    await expect(loadKeyForProvider("openai")).rejects.toThrow(ProviderKeyMissingError);
  });

  it("keeps using an ambient key when there is no subscription login (unchanged)", async () => {
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    expect(await loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    expect(await listKeySources()).toEqual([{ provider: "openai", source: "env", active: true }]);
    expect(await listIgnoredAmbientKeys()).toEqual([]);
  });

  it("keeps env support for a provider that has no subscription login at all", async () => {
    process.env.DEEPSEEK_API_KEY = DEEPSEEK_FIXTURE_KEY;
    expect(await loadKeyForProvider("deepseek")).toBe(DEEPSEEK_FIXTURE_KEY);
    expect(await listKeySources()).toEqual([{ provider: "deepseek", source: "env", active: true }]);
  });

  it("a detached child (fresh module state, inherited env) applies the same rule", async () => {
    // The parent put a CLI-stored key in the child's environment; another
    // provider's key is ambient. The child has no in-memory record of either.
    oauthLoggedIn.add("openai");
    oauthLoggedIn.add("xai");
    writeFileSync(join(dir, ".env"), `OPENAI_API_KEY=${FIXTURE_KEY}\n`);
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    process.env.XAI_API_KEY = XAI_FIXTURE_KEY;
    try {
      vi.resetModules();
      const child = await import("../keychain.js");
      expect(await child.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
      await expect(child.loadKeyForProvider("xai")).rejects.toThrow();
    } finally {
      delete process.env.XAI_API_KEY;
    }
  });
});
