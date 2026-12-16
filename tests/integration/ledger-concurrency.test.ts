import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../../src/models/registry.js";
import { reserve } from "../../src/usage/ledger.js";
import type { ReservationToken } from "../../src/usage/types.js";
import { CapBreachError } from "../../src/usage/types.js";

describe("USAGE-03: reservation ledger atomicity (Pitfall 2 + 7)", () => {
  it("10-parallel reserve never overshoots cap", async () => {
    await loadCatalog();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "muonroi-ledger-"));
    await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ cap: { monthly_usd: 1.0 } }));

    const args = {
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      estInputTokens: 80_000,
      estOutputTokens: 20_000,
      homeOverride: home,
    };

    // Each ~ $0.18 ($1/M * 0.08M + $5/M * 0.02M = 0.08 + 0.10 = 0.18)
    const results = await Promise.all(Array.from({ length: 10 }, () => reserve(args)));
    const accepted = results.filter((r) => !(r instanceof CapBreachError)) as ReservationToken[];
    const total = accepted.reduce((s, t) => s + t.projected_usd, 0);

    expect(total).toBeLessThanOrEqual(1.0);
    expect(accepted.length).toBeLessThan(10);
    // With $0.18 per reservation and $1.00 cap, at most 5 can succeed (5*0.18=0.90)
    expect(accepted.length).toBeLessThanOrEqual(5);
  });
});
