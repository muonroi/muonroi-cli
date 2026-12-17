/**
 * F0 round 2 — the code that decides the PRIMARY credential at startup must use
 * the fail-closed login probe, not "did the tokens parse": a corrupt/half-written
 * token file with an ambient MUONROI_API_KEY must not leave that key primary.
 * Fixtures only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";

const AMBIENT = `sk-ambient-main-${"m".repeat(24)}`;
let dir: string;
let modelId: string;
const savedEnv = new Map<string, string | undefined>();

function tokenFile(body: string): void {
  mkdirSync(join(dir, "auth"), { recursive: true });
  writeFileSync(join(dir, "auth", "openai.json"), body);
}

beforeAll(async () => {
  await loadCatalog();
  modelId = getTestModelForProvider("openai", "fast");
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-auth-"));
  process.env.MUONROI_AUTH_DIR = join(dir, "auth");
  process.env.MUONROI_ENV_FILE = join(dir, ".env");
  for (const name of ["OPENAI_API_KEY", "MUONROI_TEST_NO_KEYCHAIN"]) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterEach(() => {
  delete process.env.MUONROI_AUTH_DIR;
  delete process.env.MUONROI_ENV_FILE;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Fresh modules: the keychain's positive login-probe cache is module-level. */
async function fresh() {
  vi.resetModules();
  return import("../model-auth.js");
}

describe("startup credential under the subscription-first policy", () => {
  it("corrupt token file + ambient configured key => 'oauth', not the ambient key", async () => {
    tokenFile('{"accessToken":"fixture-half');
    const { hasOAuthForModel, resolveStartupApiKey } = await fresh();
    expect(await hasOAuthForModel(modelId)).toBe(true);
    expect(await resolveStartupApiKey(modelId, AMBIENT)).toBe("oauth");
  });

  it("no token file + configured key => the configured key (headless / CI unchanged)", async () => {
    const { hasOAuthForModel, resolveStartupApiKey } = await fresh();
    expect(await hasOAuthForModel(modelId)).toBe(false);
    expect(await resolveStartupApiKey(modelId, AMBIENT)).toBe(AMBIENT);
  });

  it("no token file, no configured key => nothing (wizard path)", async () => {
    const { resolveStartupApiKey } = await fresh();
    expect(await resolveStartupApiKey(modelId, undefined)).toBeUndefined();
  });
});
