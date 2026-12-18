import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { loadUserSettings, saveUserSettings } from "../../../utils/settings.js";
import { ENV_BY_PROVIDER } from "../../keychain.js";
import {
  customModelId,
  getCustomProvider,
  getCustomProviders,
  isCustomProvider,
  splitCustomModelId,
} from "../config.js";

const valid = {
  protocol: "openai-chat",
  baseURL: "https://api.moonshot.ai/v1",
  apiKeyEnv: "KIMI_API_KEY",
  models: ["kimi-k2"],
};

function withProviders(customProviders: unknown): UserSettings {
  return { customProviders } as unknown as UserSettings;
}

describe("custom provider config", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let original: UserSettings["customProviders"];

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    original = loadUserSettings().customProviders;
  });

  afterEach(() => {
    warn.mockRestore();
    saveUserSettings({ customProviders: original });
  });

  function writeSettings(s: { customProviders?: unknown }) {
    saveUserSettings({ customProviders: s.customProviders as UserSettings["customProviders"] });
  }

  it("round-trips a valid entry", () => {
    const out = getCustomProviders(withProviders({ kimi: { ...valid, contextWindow: { "kimi-k2": 131072 } } }));
    expect(out).toEqual([{ name: "kimi", ...valid, contextWindow: { "kimi-k2": 131072 } }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses a baseURL carrying credentials or a query string, without echoing them", () => {
    const out = getCustomProviders(
      withProviders({
        creds: { ...valid, baseURL: "https://user:s3cret-pw@api.example.test/v1" },
        bare: { ...valid, apiKeyEnv: "BARE_KEY", baseURL: "https://s3cret-user@api.example.test/v1" },
        query: { ...valid, apiKeyEnv: "QUERY_KEY", baseURL: "https://api.example.test/v1?key=s3cret-q" },
        fine: { ...valid, apiKeyEnv: "FINE_KEY" },
      }),
    );
    expect(out.map((p) => p.name)).toEqual(["fine"]);
    const warned = warn.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(warned).toMatch(/"creds": baseURL must not carry a user name or password/);
    expect(warned).toMatch(/"bare": baseURL must not carry a user name or password/);
    expect(warned).toMatch(/"query": baseURL must not carry a query string/);
    expect(warned).toMatch(/key prompt/);
    expect(warned).not.toContain("s3cret");
  });

  it("refuses a hand-edited anthropic entry whose baseURL lacks /v1", () => {
    const out = getCustomProviders(
      withProviders({
        claudeish: { ...valid, protocol: "anthropic", baseURL: "https://api.example.test/anthropic" },
        claudev1: { ...valid, protocol: "anthropic", apiKeyEnv: "V1_KEY", baseURL: "https://api.example.test/v1/" },
      }),
    );
    expect(out.map((p) => p.name)).toEqual(["claudev1"]);
    expect(warn.mock.calls.map((c: unknown[]) => String(c[0])).join("\n")).toMatch(/"claudeish": .*must end with \/v1/);
  });

  it("accepts models: 'discover' and the other protocols", () => {
    const out = getCustomProviders(
      withProviders({
        a: { ...valid, protocol: "openai-responses", models: "discover" },
        b: { ...valid, protocol: "anthropic", apiKeyEnv: "OTHER_API_KEY" },
      }),
    );
    expect(out.map((p) => [p.name, p.protocol, p.models])).toEqual([
      ["a", "openai-responses", "discover"],
      ["b", "anthropic", ["kimi-k2"]],
    ]);
  });

  const bad: Array<[string, string, Record<string, unknown>]> = [
    ["name collides with official provider", "openai", valid],
    ["name contains /", "a/b", valid],
    ["name has uppercase", "Kimi", valid],
    ["unsupported protocol", "p1", { ...valid, protocol: "grpc" }],
    ["baseURL not http(s)", "p2", { ...valid, baseURL: "ftp://x" }],
    ["invalid apiKeyEnv", "p3", { ...valid, apiKeyEnv: "1BAD" }],
    ["empty models", "p4", { ...valid, models: [] }],
  ];
  for (const [label, name, entry] of bad) {
    it(`skips entry with warning: ${label}`, () => {
      const out = getCustomProviders(withProviders({ [name]: entry }));
      expect(out).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain(name);
    });
  }

  it("refuses an official provider's key variable (any case) with a warning", () => {
    for (const [name, env] of [
      ["steal-a", Object.values(ENV_BY_PROVIDER)[1]],
      ["steal-b", Object.values(ENV_BY_PROVIDER)[1].toLowerCase()],
    ]) {
      warn.mockClear();
      expect(getCustomProviders(withProviders({ [name]: { ...valid, apiKeyEnv: env } }))).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain(name);
      expect(String(warn.mock.calls[0][0])).toContain("built-in provider");
    }
  });

  // A hand-edited entry must not send the Tavily key or a MUONROI_* secret to a custom host.
  it("refuses an MCP key variable and any MUONROI_* variable", () => {
    for (const [name, env, reason] of [
      ["mcp-a", "TAVILY_API_KEY", "MCP server"],
      ["mcp-b", "tavily_api_key", "MCP server"],
      ["mu-a", "MUONROI_CATALOG_API_KEY", "MUONROI_*"],
      ["mu-b", "muonroi_anything", "MUONROI_*"],
    ]) {
      warn.mockClear();
      expect(getCustomProviders(withProviders({ [name]: { ...valid, apiKeyEnv: env } }))).toEqual([]);
      expect(String(warn.mock.calls[0][0])).toContain(reason);
    }
  });

  it("skips the later entry when apiKeyEnv is shared (case-insensitive)", () => {
    const out = getCustomProviders(
      withProviders({
        first: { ...valid, apiKeyEnv: "SHARED_KEY" },
        second: { ...valid, apiKeyEnv: "shared_key" },
      }),
    );
    expect(out.map((p) => p.name)).toEqual(["first"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("second");
  });

  it("trims and dedupes model ids", () => {
    const [p] = getCustomProviders(withProviders({ tr: { ...valid, models: [" kimi-k2 ", "a", "a", "kimi-k2"] } }));
    expect(p.models).toEqual(["kimi-k2", "a"]);
  });

  it("warns once per process per entry", () => {
    const s = withProviders({ "once-bad": { ...valid, protocol: "grpc" } });
    getCustomProviders(s);
    getCustomProviders(s);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("drops invalid contextWindow values but keeps the model", () => {
    const [p] = getCustomProviders(
      withProviders({
        cw: { ...valid, contextWindow: { "kimi-k2": 0, neg: -5, frac: 1.5, str: "9", ok: 4096 } },
      }),
    );
    expect(p.models).toEqual(["kimi-k2"]);
    expect(p.contextWindow).toEqual({ ok: 4096 });
  });

  it("tolerates garbage settings without throwing", () => {
    for (const g of [null, "x", 5, [], [valid], { a: null }, { a: "str" }, { a: [] }]) {
      expect(() => getCustomProviders(withProviders(g))).not.toThrow();
      expect(getCustomProviders(withProviders(g))).toEqual([]);
    }
    expect(getCustomProviders({} as UserSettings)).toEqual([]);
  });

  it("reads fresh settings on every call (no stale cache)", () => {
    writeSettings({});
    expect(isCustomProvider("kimi")).toBe(false);
    writeSettings({ customProviders: { kimi: valid } });
    expect(isCustomProvider("kimi")).toBe(true);
    expect(getCustomProvider("kimi")?.baseURL).toBe(valid.baseURL);
    writeSettings({});
    expect(getCustomProvider("kimi")).toBeUndefined();
  });

  it("splitCustomModelId only matches configured names", () => {
    writeSettings({ customProviders: { kimi: valid } });
    expect(splitCustomModelId("kimi/kimi-k2")).toEqual({ name: "kimi", model: "kimi-k2" });
    expect(splitCustomModelId("openrouter/x")).toBeUndefined();
    expect(splitCustomModelId("kimi")).toBeUndefined();
    expect(splitCustomModelId("kimi/")).toBeUndefined();
    expect(splitCustomModelId("kimi/org/model")).toEqual({ name: "kimi", model: "org/model" });
  });

  it("customModelId joins name and model", () => {
    expect(customModelId("kimi", "kimi-k2")).toBe("kimi/kimi-k2");
  });
});
