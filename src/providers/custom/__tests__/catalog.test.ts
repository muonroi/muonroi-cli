import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { isProviderDisabled, loadUserSettings, saveUserSettings } from "../../../utils/settings.js";

vi.mock("../../../models/catalog-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../models/catalog-client.js")>();
  const model = (id: string, provider: string, tier: string, context_window: number, aliases?: string[]) => ({
    id,
    ...(aliases ? { aliases } : {}),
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
      models: [
        model("gpt-5.4", "openai", "fast", 400000),
        model("audio-only", "stepfun", "fast", 0),
        // An official gateway-prefixed row: `opencode` is a prefix the official catalog itself uses.
        model("opencode/kimi-k3", "opencode-go", "fast", 128000, ["opencode/kimi-k2.6"]),
      ],
    }),
  };
});

const { customModelRows, setDiscoveredModels } = await import("../catalog.js");
const { isCustomProvider, validateCustomProvider } = await import("../config.js");
const { detectProviderForModel } = await import("../../runtime.js");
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
    // A prefix the official catalog does not use never falls back to an official model.
    expect(getModelInfo("gateway/gpt-5.4")).toBeUndefined();
  });

  it("a removed custom provider's id fails loudly instead of resolving to the official model", async () => {
    configure({ proxy: { ...base, models: ["gpt-5.4"] } });
    await loadCatalog();
    expect(getModelInfo("proxy/gpt-5.4")?.provider).toBe("proxy");
    configure({});
    await loadCatalog();
    expect(getModelInfo("proxy/gpt-5.4")).toBeUndefined();
    expect(normalizeModelId("proxy/gpt-5.4")).toBe("proxy/gpt-5.4");
  });

  it("an invalid custom entry's id fails loudly instead of resolving to the official model", async () => {
    // A hand-edited entry naming an official key variable is refused at read time.
    configure({ proxy: { ...base, apiKeyEnv: "OPENAI_API_KEY", models: ["gpt-5.4"] } });
    await loadCatalog();
    expect(getModelInfo("proxy/gpt-5.4")).toBeUndefined();
    expect(normalizeModelId("proxy/gpt-5.4")).toBe("proxy/gpt-5.4");
  });

  it("still resolves a gateway prefix the official catalog uses", async () => {
    configure({});
    await loadCatalog();
    expect(getModelInfo("opencode/gpt-5.4")?.id).toBe("gpt-5.4");
    expect(getModelInfo("opencode/kimi-k2.6")?.id).toBe("opencode/kimi-k3");
  });

  it("official wins: a custom name that prefixes official ids or aliases is skipped and warned", async () => {
    configure({ opencode: { ...base, apiKeyEnv: "OC_PROXY_KEY", models: ["kimi-k2.6", "kimi-k9"] } });
    await loadCatalog();
    expect(getModelsForProvider("opencode")).toEqual([]);
    expect(getModelInfo("opencode/kimi-k9")).toBeUndefined();
    expect(getModelInfo("opencode/kimi-k2.6")?.provider).toBe("opencode-go");
    expect(isCustomProvider("opencode")).toBe(false);
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join("\n");
    expect(warns).toMatch(/skipping provider "opencode": .*official catalog/);
    expect(validateCustomProvider("opencode", { ...base, models: ["x"] }, new Set())).toMatch(/official catalog/);
  });

  it("detectProviderForModel names a configured custom provider for an id it has no row for", async () => {
    // A discover provider whose discovery failed has no rows; the prefix heuristics would say "deepseek".
    configure({ "deepseek-proxy": { ...base, apiKeyEnv: "DSP_KEY", models: "discover" } });
    await loadCatalog();
    expect(getModelInfo("deepseek-proxy/deepseek-v4-flash")).toBeUndefined();
    expect(detectProviderForModel("deepseek-proxy/deepseek-v4-flash")).toBe("deepseek-proxy");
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
