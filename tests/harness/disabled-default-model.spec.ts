/**
 * TUI boot with a disabled user `defaultModel` (user report: "crashes immediately when the default
 * model is disabled"). Before the fix the Agent constructor threw
 * `Preferred orchestrator model "<id>" is disabled.` before the renderer mounted, so the TUI never drew
 * and the process exited 1 with `Unhandled rejection` + a stack. Now the pin is skipped, the session
 * boots on an enabled model, and the skip is shown once as the existing boot toast (id=toast).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup.js";
import { loadCatalog, MODELS } from "../../src/models/registry.js";
import { isWorkerModelEligible } from "../../src/orchestrator/orchestration-policy.js";
import { spawnHarness } from "./helpers.js";

describe("TUI boot with a disabled default model", { retry: 0 }, () => {
  let seed: { id: string; provider: string };

  beforeAll(async () => {
    await loadCatalog();
    // A provider with two eligible rows, so disabling one leaves an enabled fallback on the same provider.
    const row = MODELS.find(
      (r) =>
        r.provider &&
        isWorkerModelEligible(r) &&
        MODELS.some((o) => o.provider === r.provider && o.id !== r.id && isWorkerModelEligible(o)),
    );
    if (!row?.provider) throw new Error("fixture catalog has no provider with two eligible models");
    seed = { id: row.id, provider: row.provider };
  });

  it("boots to the composer and shows the skipped-pin notice as a toast", async () => {
    const home = mkdtempSync(join(tmpdir(), "ddm-harness-home-"));
    mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
    writeFileSync(
      join(home, ".muonroi-cli", "user-settings.json"),
      JSON.stringify({ defaultProvider: seed.provider, defaultModel: seed.id, disabledModels: [seed.id] }),
    );
    const ctx = await spawnHarness({ cwd: home, env: { MUONROI_MODEL: "" } });
    ctx.proc.stdout?.resume();
    const { driver } = ctx;
    try {
      await driver.wait_for({ selector: "id=toast", timeoutMs: 30_000 });
      const toast = driver.query("id=toast");
      expect(toast?.name).toContain(`Configured model "${seed.id}"`);
      expect(toast?.name).toContain("Re-enable it in /providers");
      await driver.wait_for({ selector: "id=composer", timeoutMs: 20_000 });
      expect(ctx.proc.exitCode).toBeNull();
    } finally {
      ctx.proc.kill();
      ctx.cleanup();
      bestEffortRemoveSync(home, "ddm harness home");
    }
  }, 90_000);
});
