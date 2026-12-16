import { beforeAll, describe, expect, it } from "vitest";
import { loadCatalog } from "../models/registry.js";
import { lookupPricing } from "./pricing.js";

describe("lookupPricing", () => {
  beforeAll(async () => {
    await loadCatalog();
  });

  // --- Catalog-first path ---

  it("catalog path: deepseek-v4-flash returns pricing from catalog", () => {
    const p = lookupPricing("deepseek", "deepseek-v4-flash");
    expect(p).toBeDefined();
    expect(p!.input_per_million_usd).toBe(0.27);
    expect(p!.output_per_million_usd).toBe(1.1);
    expect(p!.cached_input_per_million_usd).toBe(0.027);
  });

  it("catalog path: deepseek-v4-pro returns pricing from catalog with cached_input", () => {
    const p = lookupPricing("deepseek", "deepseek-v4-pro");
    expect(p).toBeDefined();
    expect(p!.input_per_million_usd).toBe(0.55);
    expect(p!.output_per_million_usd).toBe(2.19);
    expect(p!.cached_input_per_million_usd).toBe(0.055);
  });

  it("catalog path: zai glm-4.7 returns pricing from catalog", () => {
    const p = lookupPricing("zai", "glm-4.7");
    expect(p).toBeDefined();
    expect(p!.input_per_million_usd).toBe(0.6);
    expect(p!.output_per_million_usd).toBe(2.2);
  });

  it("never infers a retired or missing price from a local table", () => {
    expect(lookupPricing("anthropic", "claude-3-5-sonnet-latest")).toBeUndefined();
    expect(lookupPricing("openai", "gpt-4o")).toBeUndefined();
  });

  it("bills the catalog alias only for the matching provider", () => {
    expect(lookupPricing("anthropic", "sonnet")).toEqual(lookupPricing("anthropic", "claude-sonnet-5-5"));
    expect(lookupPricing("anthropic", "sonnet")?.cache_write_per_million_usd).toBe(2.5);
    expect(lookupPricing("openai", "sonnet")).toBeUndefined();
  });

  it("returns undefined for unknown provider", () => {
    expect(lookupPricing("nonexistent", "model")).toBeUndefined();
  });

  it("returns undefined for unknown model on a known provider (not ollama)", () => {
    expect(lookupPricing("anthropic", "nonexistent-model")).toBeUndefined();
  });

  it("distinguishes a free catalog row from an unpriced local model", () => {
    expect(lookupPricing("opencode-go", "opencode/glm-5.2")).toMatchObject({
      input_per_million_usd: 0,
      output_per_million_usd: 0,
    });
    expect(lookupPricing("ollama", "any-model-here")).toBeUndefined();
  });
});
