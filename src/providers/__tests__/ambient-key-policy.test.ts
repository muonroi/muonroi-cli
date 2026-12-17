/**
 * F0 — subscription is primary; an API key is a secondary path the user opts
 * into. An ambient process/User-scope env key must never drive (or silently
 * back up) a provider that has a subscription login. The policy is FAIL-CLOSED:
 * any doubt about the login (corrupt/locked token file, registry module that
 * failed to load) reads as "login exists". Fixtures only: no real key, token or
 * .env file is read.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FIXTURE_KEY = "fixture-openai-key-0123456789";
const OTHER_FIXTURE_KEY = "different-ambient-key-9876543210";
const DEEPSEEK_FIXTURE_KEY = "fixture-deepseek-key-0123456789";
const XAI_FIXTURE_KEY = "ambient-xai-key-0123456789abc";
const VALID_TOKENS = JSON.stringify({ accessToken: "fixture-token", refreshToken: "fixture-refresh", expiresAt: 0 });

let dir: string;
let authDir: string;
// The developer machine may carry real provider keys: save, clear, restore them
// (names only are touched here; values are never read into assertions or logs).
const PROVIDER_ENV_NAMES = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "OLLAMA_API_KEY",
  "ZAI_API_KEY",
  "OPENCODE_GO_API_KEY",
  "STEPFUN_API_KEY",
];
const savedEnv = new Map<string, string | undefined>();

/** Make `stat` fail the way a locked / permission-denied token file does (errno-agnostic across OSes). */
function lockStat(code: string): void {
  vi.doMock("node:fs/promises", async (orig) => ({
    ...(await orig<typeof import("node:fs/promises")>()),
    stat: async () => {
      throw Object.assign(new Error("fixture: token file locked"), { code });
    },
  }));
}

/** Fresh module state per test: the login probe cache and once-latches are module-level. */
async function fresh() {
  vi.resetModules();
  return import("../keychain.js");
}

function writeTokenFile(provider: string, body: string = VALID_TOKENS): void {
  mkdirSync(authDir, { recursive: true });
  writeFileSync(join(authDir, `${provider}.json`), body);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ambient-policy-"));
  authDir = join(dir, "auth");
  process.env.MUONROI_ENV_FILE = join(dir, ".env");
  process.env.MUONROI_AUTH_DIR = authDir;
  for (const name of PROVIDER_ENV_NAMES) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterEach(() => {
  delete process.env.MUONROI_ENV_FILE;
  delete process.env.MUONROI_AUTH_DIR;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  vi.restoreAllMocks();
  vi.doUnmock("../auth/registry.js");
  vi.doUnmock("node:fs/promises");
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("ambient env key vs subscription login", () => {
  it("ignores an ambient key when the provider has a subscription login", async () => {
    writeTokenFile("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    const kc = await fresh();
    await expect(kc.loadKeyForProvider("openai")).rejects.toThrow(kc.ProviderKeyMissingError);
    expect(await kc.listStoredProviders()).not.toContain("openai");
  });

  it("reports the ignored key with a notice that never contains the value", async () => {
    writeTokenFile("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    const kc = await fresh();
    expect(await kc.listIgnoredAmbientKeys()).toEqual([{ provider: "openai", envName: "OPENAI_API_KEY" }]);
    const lines = await kc.describeIgnoredAmbientKeys();
    expect(lines).toEqual([
      "OPENAI_API_KEY in your environment is ignored; subscription login is primary. Opt in with `muonroi-cli keys set openai`.",
    ]);
    expect(lines.join("\n")).not.toContain(FIXTURE_KEY);
  });

  it("logs the ignored ambient key once per provider, without the value", async () => {
    writeTokenFile("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    vi.resetModules();
    const { logger } = await import("../../utils/logger.js");
    const kc = await import("../keychain.js");
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) await kc.loadKeyForProvider("openai").catch(() => undefined);
    const ambientLogs = debug.mock.calls.filter((c) => String(c[1]).includes("ambient"));
    expect(ambientLogs).toHaveLength(1);
    expect(JSON.stringify(ambientLogs)).not.toContain(FIXTURE_KEY);
  });

  it("uses a CLI-stored key (explicit opt-in) alongside the subscription login", async () => {
    writeTokenFile("openai");
    const kc = await fresh();
    await kc.setKeyForProvider("openai", FIXTURE_KEY);
    expect(await kc.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    expect(await kc.listIgnoredAmbientKeys()).toEqual([]);
    expect(await kc.listKeySources()).toEqual([{ provider: "openai", source: "cli-store", active: true }]);
  });

  it("prefers the explicitly stored key when an ambient key disagrees with it", async () => {
    writeTokenFile("openai");
    writeFileSync(join(dir, ".env"), `OPENAI_API_KEY=${FIXTURE_KEY}\n`);
    process.env.OPENAI_API_KEY = OTHER_FIXTURE_KEY;
    const kc = await fresh();
    expect(await kc.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    expect(await kc.listKeySources()).toEqual([{ provider: "openai", source: "cli-store", active: true }]);
    expect(await kc.listIgnoredAmbientKeys()).toEqual([]);
  });

  it("keeps using an ambient key when there is no subscription login (unchanged)", async () => {
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    const kc = await fresh();
    expect(await kc.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    expect(await kc.listKeySources()).toEqual([{ provider: "openai", source: "env", active: true }]);
    expect(await kc.listIgnoredAmbientKeys()).toEqual([]);
  });

  it("keeps env support for a provider that has no subscription login at all", async () => {
    writeTokenFile("openai");
    process.env.DEEPSEEK_API_KEY = DEEPSEEK_FIXTURE_KEY;
    const kc = await fresh();
    expect(await kc.loadKeyForProvider("deepseek")).toBe(DEEPSEEK_FIXTURE_KEY);
    expect(await kc.listKeySources()).toEqual([{ provider: "deepseek", source: "env", active: true }]);
  });

  it("a detached child (fresh module state, inherited env) applies the same rule", async () => {
    writeTokenFile("openai");
    writeTokenFile("xai");
    writeFileSync(join(dir, ".env"), `OPENAI_API_KEY=${FIXTURE_KEY}\n`);
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    process.env.XAI_API_KEY = XAI_FIXTURE_KEY;
    const child = await fresh();
    expect(await child.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    await expect(child.loadKeyForProvider("xai")).rejects.toThrow();
  });
});

describe("fail-closed: doubt about the login means the ambient key stays ignored", () => {
  it("a corrupt / half-written token file still counts as a login", async () => {
    writeTokenFile("openai", '{"accessToken":"fixture-tok');
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    const kc = await fresh();
    await expect(kc.loadKeyForProvider("openai")).rejects.toThrow(kc.ProviderKeyMissingError);
    expect(await kc.listIgnoredAmbientKeys()).toEqual([{ provider: "openai", envName: "OPENAI_API_KEY" }]);
  });

  it("a locked / unreadable token file (EBUSY/EACCES) counts as a login and warns once", async () => {
    writeTokenFile("openai");
    lockStat("EBUSY");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    vi.resetModules();
    const { logger } = await import("../../utils/logger.js");
    const kc = await import("../keychain.js");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) await expect(kc.loadKeyForProvider("openai")).rejects.toThrow();
    expect(warn.mock.calls.filter((c) => String(c[1]).includes("unreadable"))).toHaveLength(1);
  });

  it("a registry whose OAuth module failed to load does not drop the login", async () => {
    writeTokenFile("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    vi.resetModules();
    vi.doMock("../auth/registry.js", () => ({
      listOAuthProviderIds: async () => [],
      getOAuthProviderConfig: async () => undefined,
      loadOAuthRegistry: async () => ({}),
    }));
    const kc = await import("../keychain.js");
    await expect(kc.loadKeyForProvider("openai")).rejects.toThrow(kc.ProviderKeyMissingError);
  });

  it("a registry that throws on import does not drop the login either", async () => {
    writeTokenFile("openai");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    vi.resetModules();
    vi.doMock("../auth/registry.js", () => {
      throw new Error("fixture: oauth module failed to load");
    });
    const kc = await import("../keychain.js");
    await expect(kc.loadKeyForProvider("openai")).rejects.toThrow(kc.ProviderKeyMissingError);
  });

  it("a missing token file (headless / CI) leaves the ambient key usable", async () => {
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    const kc = await fresh();
    expect(await kc.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
  });

  it("never caches a stale 'no login': a login made right after the first probe is noticed at once", async () => {
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    const kc = await fresh();
    expect(await kc.loadKeyForProvider("openai")).toBe(FIXTURE_KEY);
    writeTokenFile("openai"); // /login finished, well inside the 2 s window
    await expect(kc.loadKeyForProvider("openai")).rejects.toThrow(kc.ProviderKeyMissingError);
  });

  it("a broken auth dir only fails closed for providers that CAN have a login (R40)", async () => {
    lockStat("EACCES");
    process.env.OPENAI_API_KEY = FIXTURE_KEY;
    process.env.DEEPSEEK_API_KEY = DEEPSEEK_FIXTURE_KEY;
    const kc = await fresh();
    await expect(kc.loadKeyForProvider("openai")).rejects.toThrow(kc.ProviderKeyMissingError);
    expect(await kc.loadKeyForProvider("deepseek")).toBe(DEEPSEEK_FIXTURE_KEY);
  });

  it("lists the providers that have a subscription login", async () => {
    writeTokenFile("openai");
    const kc = await fresh();
    expect(await kc.listSubscriptionLogins()).toEqual(["openai"]);
  });
});

describe("tokenFileState", () => {
  it("is absent only for ENOENT, present for any existing file (corrupt included), unreadable otherwise", async () => {
    vi.resetModules();
    const { tokenFileState } = await import("../auth/token-store.js");
    expect(await tokenFileState("openai")).toBe("absent");
    writeTokenFile("openai", "{not json");
    expect(await tokenFileState("openai")).toBe("present");
    vi.resetModules();
    lockStat("EACCES");
    const locked = await import("../auth/token-store.js");
    expect(await locked.tokenFileState("openai")).toBe("unreadable");
  });
});
