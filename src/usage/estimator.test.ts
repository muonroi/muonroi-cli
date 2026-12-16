import { beforeAll, describe, expect, it } from "vitest";
import { loadCatalog } from "../models/registry.js";
import { estimateTokensFromChars, projectCostUSD } from "./estimator.js";

beforeAll(loadCatalog);

describe("estimator", () => {
  describe("projectCostUSD", () => {
    it("computes cost for known anthropic model", () => {
      const cost = projectCostUSD("anthropic", "claude-sonnet-5-5", 1_000_000, 1_000_000);
      expect(cost).toBeCloseTo(12.0, 4);
    });

    it("returns 0 for unknown model", () => {
      const cost = projectCostUSD("anthropic", "nonexistent-model", 1_000_000, 1_000_000);
      expect(cost).toBe(0);
    });

    it("returns 0 for unknown provider", () => {
      const cost = projectCostUSD("unknown-provider", "gpt-4o", 1_000_000, 1_000_000);
      expect(cost).toBe(0);
    });

    it("unpriced local inference still projects zero cost", () => {
      const cost = projectCostUSD("ollama", "llama3.2", 1_000_000, 1_000_000);
      expect(cost).toBe(0);
    });

    it("computes haiku cost correctly", () => {
      const cost = projectCostUSD("anthropic", "claude-haiku-5-5", 100_000, 25_000);
      expect(cost).toBeCloseTo(0.0225, 4);
    });
  });

  describe("estimateTokensFromChars", () => {
    it("divides chars by 4 and rounds up", () => {
      expect(estimateTokensFromChars(100)).toBe(25);
      expect(estimateTokensFromChars(101)).toBe(26);
      expect(estimateTokensFromChars(0)).toBe(0);
    });
  });
});
