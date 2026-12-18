/**
 * A custom provider reads its key from its own env var (`apiKeyEnv`). When that variable is unset the
 * TUI must say WHICH variable, not the generic "Add an API key", which points at /providers K, a path
 * that stores official keys only. Fixtures only; no request is sent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog } from "../../models/registry.js";
import { __resetProviderFactoryRegistry } from "../../providers/runtime.js";
import { closeDatabase } from "../../storage/db.js";
import { saveUserSettings } from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";

let home: string;
let cwd: string;
let agent: Agent | undefined;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-custom-nokey-"));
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
  vi.stubEnv("MUONROI_BACKGROUND_CHILD", "0");
  vi.stubEnv("NOKEY_PROXY_API_KEY", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  closeDatabase();
  __resetProviderFactoryRegistry();
  saveUserSettings({
    customProviders: {
      "nokey-proxy": {
        protocol: "openai-chat",
        baseURL: "http://127.0.0.1:1/v1",
        apiKeyEnv: "NOKEY_PROXY_API_KEY",
        models: ["m1"],
      },
    },
  });
  await loadCatalog();
  // After the catalog load (served by the suite's loopback catalog server): nothing else may hit the network.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("no network in this test");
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

describe("custom provider with no key", () => {
  it("names the custom provider's env var instead of the generic message", async () => {
    agent = new Agent(undefined, undefined, "nokey-proxy/m1", 1, { persistSession: false, permissionMode: "safe" });
    await (agent as unknown as { _initOAuthProvider(): Promise<void> })._initOAuthProvider();
    let message = "";
    try {
      agent.getProvider();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^API key required\./);
    expect(message).toContain("NOKEY_PROXY_API_KEY");
    expect(message).toContain("nokey-proxy");
  }, 30_000);
});
