/**
 * USAGE-07: Large file recursion — high-cost single reservation breaches cap.
 *
 * Simulates a tool that "writes 10MB then re-reads" by reserving with
 * very high estOut tokens (625k tokens ~ 2.5M chars). The ledger must
 * project this as a single high-cost reservation that breaches cap
 * on the first attempt if cost exceeds the configured cap.
 */
import { describe, expect, it } from "vitest";
import { reserve } from "../../src/usage/ledger.js";
import { CapBreachError } from "../../src/usage/types.js";
import { setupRunawayHome } from "./harness.js";

describe("USAGE-07: large file recursion breaches cap on single reservation", () => {
  it("single high-cost reservation exceeds cap immediately", async () => {
    const home = await setupRunawayHome({ capUsd: 0.5 });
    // 625k output tokens @ $5/M = $3.125 — far exceeds $0.50 cap
    const tok = await reserve({
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      estInputTokens: 10_000,
      estOutputTokens: 625_000,
      homeOverride: home,
    });
    expect(tok).toBeInstanceOf(CapBreachError);
  });

  it("moderate cost passes, then second large file breaches", async () => {
    const home = await setupRunawayHome({ capUsd: 1.0 });
    // First: small request — $0.04 + $0.05 = $0.09
    const tok1 = await reserve({
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      estInputTokens: 40_000,
      estOutputTokens: 10_000,
      homeOverride: home,
    });
    expect(tok1).not.toBeInstanceOf(CapBreachError);

    // Second: large file — 625k out @ $5/M = $3.125 (0.09 + 3.125 > 1.00)
    const tok2 = await reserve({
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      estInputTokens: 10_000,
      estOutputTokens: 625_000,
      homeOverride: home,
    });
    expect(tok2).toBeInstanceOf(CapBreachError);
  });
});
