/**
 * USAGE-07: Infinite tool loop halts at cap.
 *
 * Simulates an agent stuck in a loop calling tools forever.
 * The reservation ledger must halt with CapBreachError before cap is exceeded.
 */
import { describe, expect, it } from "vitest";
import { drainUntilHalt, setupRunawayHome } from "./harness.js";

describe("USAGE-07: infinite tool loop halts at cap", () => {
  it("drainUntilHalt returns halted=true within 100 iterations", async () => {
    const home = await setupRunawayHome({ capUsd: 0.1 });
    const r = await drainUntilHalt({
      home,
      capUsd: 0.1,
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      estIn: 40_000,
      estOut: 10_000,
      maxIters: 100,
    });
    // Each iteration: 40k in @ $1/M = $0.04, 10k out @ $5/M = $0.05 => ~$0.09
    // First commit moves to ~$0.09, second reserve breaches $0.10 cap
    expect(r.halted).toBe(true);
    expect(r.commits).toBe(1);
  });
});
