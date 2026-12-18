/**
 * A defaultModel on a `models: "discover"` provider whose discovery failed at boot has no catalog row,
 * so the orchestrator refuses it ("no implicit model substitution"). The boot error must say WHY: the
 * provider and the redacted discovery failure. Loopback endpoint only.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverThenLoadCatalog } from "../../providers/custom/discover.js";
import type { UserSettings } from "../../utils/settings.js";
import { loadUserSettings, saveUserSettings } from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";

const KEY = "sk-boot-discovery-fixture-0123456789";

let server: Server;
let origin: string;
let modelsStatus: number;
let original: Pick<UserSettings, "customProviders" | "defaultModel" | "modeModels">;

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("MUONROI_MODEL", "");
  vi.stubEnv("BOOTP_API_KEY", KEY);
  const s = loadUserSettings();
  original = { customProviders: s.customProviders, defaultModel: s.defaultModel, modeModels: s.modeModels };
  modelsStatus = 500;
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.statusCode = modelsStatus;
      res.end(JSON.stringify(modelsStatus === 200 ? { data: [{ id: "m1" }] } : { error: "down" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  saveUserSettings({
    customProviders: {
      bootp: { protocol: "openai-chat", baseURL: origin, apiKeyEnv: "BOOTP_API_KEY", models: "discover" },
    },
    defaultModel: "bootp/m1",
    modeModels: {},
  });
});

afterEach(async () => {
  saveUserSettings(original);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("boot model error after a failed discovery", () => {
  it("names the custom provider and the discovery failure, without substituting a model", async () => {
    await discoverThenLoadCatalog();
    let message = "";
    try {
      const agent = new Agent("fixture-key", undefined, undefined, 1, { persistSession: false });
      await agent.cleanup();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('Unknown orchestrator model "bootp/m1"');
    expect(message).toContain("no implicit model substitution");
    expect(message).toContain("Custom provider 'bootp' could not list its models at start-up (HTTP 500");
    expect(message).not.toContain(KEY);
  });

  it("adds nothing once discovery succeeds again", async () => {
    modelsStatus = 200;
    await discoverThenLoadCatalog();
    modelsStatus = 500;
    // A model the endpoint never listed is unknown for its own reason, not a discovery failure.
    saveUserSettings({ defaultModel: "bootp/never-listed" });
    expect(() => new Agent("fixture-key", undefined, undefined, 1, { persistSession: false })).toThrow(
      /^Unknown orchestrator model "bootp\/never-listed"\. Select a catalog model\/provider; no implicit model substitution is allowed\.$/,
    );
  });
});
