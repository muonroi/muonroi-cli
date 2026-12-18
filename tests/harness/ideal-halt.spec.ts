/**
 * ideal-halt.spec.ts — E2E harness spec for the halt recovery card (Task 5.2).
 *
 * Uses --inject-halt to dispatch a synthetic halt chunk after boot, bypassing
 * the need to trigger a real CB-3 sprint run inside the test. The seam is
 * documented in src/ui/app.tsx (AppStartupConfig.injectHalt) and
 * src/index.ts (--inject-halt CLI flag).
 *
 * Test trigger mechanism: --inject-halt flag (synthetic seam, not real CB-3).
 */
import type { ChildProcess } from "node:child_process";
import type { Driver } from "@muonroi/agent-harness-core/driver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnHarness, waitUntil } from "./helpers.js";

describe("ideal halt recovery card E2E", () => {
  let proc: ChildProcess;
  let driver: Driver;
  let cleanup: () => void;

  beforeAll(async () => {
    const ctx = await spawnHarness({
      extraArgs: ["-k", "FAKE_KEY_FOR_TESTS", "-m", "deepseek-v4-flash", "--inject-halt"],
    });
    proc = ctx.proc;
    driver = ctx.driver;
    cleanup = ctx.cleanup;

    // Wait for TUI to be idle (synthetic halt card is rendered immediately on mount).
    await driver.wait_for({ idle: true, timeoutMs: 15_000 });
    // POSIX race: idle can fire on the empty seq=0 frame before the halt card
    // mounts. Wait for it explicitly so subsequent tests can query it.
    await driver.wait_for({ selector: "id=ideal-halt-card", timeoutMs: 8_000 });
  }, 120_000);

  afterAll(() => {
    proc?.kill();
    cleanup?.();
  });

  it("halt recovery card is present with correct role and isModal", async () => {
    // The card should already be visible after the first idle — no user action needed.
    await driver.wait_for({ selector: "id=ideal-halt-card", timeoutMs: 8_000 });
    const card = driver.query("id=ideal-halt-card");
    expect(card).not.toBeNull();
    expect(card?.role).toBe("dialog");
    expect(card?.isModal).toBe(true);
  });

  it("card name is 'Recovery options'", () => {
    const card = driver.query("id=ideal-halt-card");
    expect(card?.name).toBe("Recovery options");
  });

  it("card contains exactly 3 option listitems", () => {
    // Options are wrapped in <Semantic role="listitem"> inside the dialog.
    const options = driver.queryAll("id=ideal-halt-card >> role=listitem");
    expect(options).toHaveLength(3);
  });

  it("first option is init_new with correct label", () => {
    const opts = driver.queryAll("id=ideal-halt-card >> role=listitem");
    // Option labels are set as the Semantic name prop.
    expect(opts[0]?.name).toBe("Init new project");
  });

  it("second option is point_to_existing", () => {
    const opts = driver.queryAll("id=ideal-halt-card >> role=listitem");
    expect(opts[1]?.name).toBe("Point to existing recipe");
  });

  it("third option is continue_as_council", () => {
    const opts = driver.queryAll("id=ideal-halt-card >> role=listitem");
    expect(opts[2]?.name).toBe("Continue as council brainstorm");
  });

  it("point_to_existing is pre-selected by default — never the destructive init_new", () => {
    // Contract since f70968ec ("derive the halt card's default instead of
    // pre-selecting a scaffold"): the cursor opens on
    // `deriveHaltRecommendation(halt).index`, not index 0. init_new scaffolds
    // into the cwd (DESTRUCTIVE_RECOVERY_OPTION_IDS) and is never the default.
    // The --inject-halt chunk carries no `advice`, so the pick is
    // "safest-available": point_to_existing is pre-selected but NOT tagged
    // "recommended" (no offered option is claimed to carry out a fix).
    const opts = driver.queryAll("id=ideal-halt-card >> role=listitem");
    expect(opts[0]?.selected).toBeFalsy();
    expect(opts[1]?.selected).toBe(true);
    expect(opts[2]?.selected).toBeFalsy();
    expect(opts[0]?.props?.destructive).toBe(true);
    expect(opts[1]?.props?.preselected).toBe(true);
    expect(opts[1]?.props?.recommended).toBe(false);
  });

  it("Down arrow moves selection to third option", async () => {
    driver.press("Down");
    // Sticky-poll the snapshot: wait_for({selector...selected}) can resolve
    // momentarily during React's re-render cycle when only the listitem with
    // the new selection is registered while the deselected one is still mid-
    // useEffect-swap. Stay in the loop until 3 consecutive snapshots agree
    // — that's longer than React's commit boundary so we know the state is
    // settled.
    let stable = 0;
    const deadline = Date.now() + 10_000;
    let opts: ReturnType<typeof driver.queryAll> = [];
    while (Date.now() < deadline) {
      opts = driver.queryAll("id=ideal-halt-card >> role=listitem");
      if (opts.length === 3 && opts[1]?.selected !== true && opts[2]?.selected === true) {
        stable++;
        if (stable >= 3) break;
      } else {
        stable = 0;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(opts[0]?.selected).toBeFalsy();
    expect(opts[1]?.selected).toBeFalsy();
    expect(opts[2]?.selected).toBe(true);
  });

  it("Escape dismisses the halt card", async () => {
    driver.press("Escape");
    // After dismiss, the card should no longer appear in the frame.
    await waitUntil(() => driver.query("id=ideal-halt-card") === null, {
      timeoutMs: 10_000,
      label: "halt card to be dismissed",
    });
    const card = driver.query("id=ideal-halt-card");
    expect(card).toBeNull();
  });
});
