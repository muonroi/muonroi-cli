import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { isProviderDisabled, loadUserSettings, saveUserSettings } from "../../../utils/settings.js";

vi.mock("../../../models/catalog-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../models/catalog-client.js")>();
  const model = (id: string, provider: string, tier: string, context_window: number) => ({
    id,
    name: id,
    context_window,
    max_output_tokens: 0,
    input_price_per_million: 1,
    output_price_per_million: 2,
    reasoning: false,
    description: `official ${id}`,
    tier,
    provider,
  });
  return {
    ...actual,
    fetchCatalogDocument: async () => ({
      models: [model("gpt-5.4", "openai", "fast", 400000), model("audio-only", "stepfun", "fast", 0)],
    }),
  };
});

const { customModelRows, setDiscoveredModels } = await import("../catalog.js");
const { canServeTextRequests, getModelByTier, getModelInfo, getModelsForProvider, loadCatalog, normalizeModelId } =
  await import("../../../models/registry.js");

const base = { protocol: "openai-chat", baseURL: "https://api.example.test/v1", apiKeyEnv: "KIMI_API_KEY" };

describe("custom provider catalog rows", () => {
  let original: UserSettings["customProviders"];
  let originalDisabled: UserSettings["disabledProviders"];

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = loadUserSettings();
    original = s.customProviders;
    originalDisabled = s.disabledProviders;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    saveUserSettings({ customProviders: original, disabledProviders: originalDisabled });
  });

  function configure(customProviders: unknown, disabledProviders?: string[]) {
    saveUserSettings({
      customProviders: customProviders as UserSettings["customProviders"],
      disabledProviders: disabledProviders as UserSettings["disabledProviders"],
    });
  }

  it("adds a row with unknown price/window/tier and survives repeated loads", async () => {
    configure({ kimi: { ...base, models: ["kimi-k2"] } });
    await loadCatalog();
    for (let i = 0; i < 2; i++) {
      const row = getModelInfo("kimi/kimi-k2");
      expect(row?.provider).toBe("kimi");
      expect(row?.inputPrice).toBeUndefined();
      expect(row?.outputPrice).toBeUndefined();
      expect(row?.contextWindow).toBeUndefined();
      expect(row?.tier).toBeUndefined();
      expect(row?.tierRouting).toBe(false);
      await loadCatalog();
    }
  });

  it("resolves a custom id by exact match before the gateway-prefix fallback", async () => {
    configure({ proxy: { ...base, models: ["gpt-5.4"] } });
    await loadCatalog();
    expect(getModelInfo("proxy/gpt-5.4")?.provider).toBe("proxy");
    expect(getModelInfo("gpt-5.4")?.provider).toBe("openai");
    expect(normalizeModelId("proxy/gpt-5.4")).toBe("proxy/gpt-5.4");
  });

  it("does not fall back to an official model for an undeclared model of a custom provider", async () => {
    configure({ proxy: { ...base, models: ["other"] } });
    await loadCatalog();
    expect(getModelInfo("proxy/gpt-5.4")).toBeUndefined();
    expect(normalizeModelId("proxy/gpt-5.4")).toBe("proxy/gpt-5.4");
    // A non-custom gateway prefix still falls back.
    expect(getModelInfo("gateway/gpt-5.4")?.id).toBe("gpt-5.4");
  });

  it("treats an undefined context window as text-capable and an official 0 as not", async () => {
    configure({ kimi: { ...base, models: ["kimi-k2"] } });
    await loadCatalog();
    expect(canServeTextRequests(getModelInfo("kimi/kimi-k2")!)).toBe(true);
    expect(getModelInfo("audio-only")?.contextWindow).toBe(0);
    expect(canServeTextRequests(getModelInfo("audio-only")!)).toBe(false);
  });

  it("flows a declared contextWindow (trimmed key) to the row and ignores unknown keys", async () => {
    configure({ kimi: { ...base, models: ["kimi-k2"], contextWindow: { " kimi-k2 ": 128000, ghost: 5 } } });
    await loadCatalog();
    expect(getModelInfo("kimi/kimi-k2")?.contextWindow).toBe(128000);
    expect(getModelInfo("kimi/ghost")).toBeUndefined();
  });

  it("never returns a custom row from tier routing", async () => {
    configure({ kimi: { ...base, models: ["kimi-k2"] } });
    await loadCatalog();
    for (const tier of ["fast", "balanced", "premium"] as const) {
      expect(getModelByTier(tier, "kimi")).toBeUndefined();
      expect(getModelByTier(tier)?.provider).not.toBe("kimi");
    }
  });

  it("includes discovered ids for models: 'discover' across reloads", async () => {
    configure({ kimi: { ...base, models: "discover" } });
    await loadCatalog();
    expect(getModelsForProvider("kimi")).toEqual([]);
    setDiscoveredModels("kimi", ["a", "b"]);
    await loadCatalog();
    await loadCatalog();
    expect(getModelsForProvider("kimi").map((m) => m.id)).toEqual(["kimi/a", "kimi/b"]);
    setDiscoveredModels("kimi", []);
  });

  it("customModelRows is pure over its inputs", () => {
    const rows = customModelRows(
      [{ name: "k", protocol: "anthropic", baseURL: "https://x.test", apiKeyEnv: "K_KEY", models: ["m", "m"] }],
      new Map(),
    );
    expect(rows.map((r) => r.id)).toEqual(["k/m"]);
  });

  it("isProviderDisabled honours a configured custom name", () => {
    configure({ kimi: { ...base, models: ["kimi-k2"] } }, ["kimi", "not-configured"]);
    expect(isProviderDisabled("kimi")).toBe(true);
    expect(isProviderDisabled("not-configured")).toBe(false);
  });
});
