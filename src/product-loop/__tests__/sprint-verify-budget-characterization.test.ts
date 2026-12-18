/**
 * sprint-verify-budget-characterization.test.ts — pins the CURRENT behaviour of
 * the verify-budget helpers (region B of sprint-runner.ts, plus the private
 * `envPositiveInt` they share) before they move out (P1 split, Task 4).
 * Coverage at 2a861175 left these paths unexercised: valid / invalid env
 * overrides for the floor, ceiling and multiplier, the floor and ceiling
 * wording of the timeout message, the no-observation and null-`lastDetail`
 * cases, `resolveVerifyBudget` without a flowDir, and its error path with a
 * non-Error value.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readBaselineVerifyCostMs = vi.fn();
vi.mock("../verify-floor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verify-floor.js")>()),
  readBaselineVerifyCostMs: (...args: unknown[]) => readBaselineVerifyCostMs(...args),
}));

import { logger } from "../../utils/logger.js";
import {
  buildVerifyTimeoutMessage,
  computeVerifyBudget,
  getVerifyBudgetCeilingMs,
  getVerifyBudgetFloorMs,
  getVerifyBudgetMultiplier,
  resolveVerifyBudget,
  type VerifyBudget,
} from "../sprint-runner.js";
import { verifyBaselinePath } from "../verify-baseline.js";

const ENV_KEYS = [
  "MUONROI_SPRINT_VERIFY_TIMEOUT_MS",
  "MUONROI_SPRINT_VERIFY_CEILING_MS",
  "MUONROI_SPRINT_VERIFY_BUDGET_MULTIPLIER",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  readBaselineVerifyCostMs.mockReset();
});

describe("env overrides (envPositiveInt and the multiplier)", () => {
  it("defaults: floor 600s, ceiling 3600s, multiplier 20", () => {
    expect(getVerifyBudgetFloorMs()).toBe(600_000);
    expect(getVerifyBudgetCeilingMs()).toBe(3_600_000);
    expect(getVerifyBudgetMultiplier()).toBe(20);
  });

  it("a positive integer overrides the floor and the ceiling (parseInt semantics)", () => {
    process.env.MUONROI_SPRINT_VERIFY_TIMEOUT_MS = "1234";
    process.env.MUONROI_SPRINT_VERIFY_CEILING_MS = "98765.9";
    expect(getVerifyBudgetFloorMs()).toBe(1234);
    expect(getVerifyBudgetCeilingMs()).toBe(98765);
  });

  it.each(["0", "-5", "abc", ""])("an invalid value %j falls back to the default", (value) => {
    process.env.MUONROI_SPRINT_VERIFY_TIMEOUT_MS = value;
    process.env.MUONROI_SPRINT_VERIFY_CEILING_MS = value;
    expect(getVerifyBudgetFloorMs()).toBe(600_000);
    expect(getVerifyBudgetCeilingMs()).toBe(3_600_000);
  });

  it("the multiplier accepts a positive float and rejects zero, negatives and junk", () => {
    process.env.MUONROI_SPRINT_VERIFY_BUDGET_MULTIPLIER = "3.5";
    expect(getVerifyBudgetMultiplier()).toBe(3.5);
    for (const bad of ["0", "-2", "abc"]) {
      process.env.MUONROI_SPRINT_VERIFY_BUDGET_MULTIPLIER = bad;
      expect(getVerifyBudgetMultiplier()).toBe(20);
    }
  });
});

describe("buildVerifyTimeoutMessage — floor/ceiling wording and observations", () => {
  const firedAtMs = Date.UTC(2026, 0, 1, 0, 0, 10);

  it("floor basis with no observation", () => {
    const budget = computeVerifyBudget(10_000, { multiplier: 2, floorMs: 600_000, ceilingMs: 3_600_000 });
    expect(budget.basis).toBe("floor");
    expect(buildVerifyTimeoutMessage({ sprintN: 1, runId: "run-f", budget, elapsedMs: 600_500, firedAtMs })).toBe(
      "verify stage exceeded its 600s budget (sprint 1, run run-f) and was aborted after 600.5s; " +
        "budget = the 600s FLOOR — derived 20.0s (baseline 10.0s x 2) was below it; " +
        "no stage activity was instrumented for this call, so nothing further was observed; " +
        "cause not diagnosed — only the observations above were measured",
    );
  });

  it("ceiling basis, with a null lastDetail read as an empty string", () => {
    const budget = computeVerifyBudget(1_000_000, { multiplier: 20, floorMs: 600_000, ceilingMs: 3_600_000 });
    expect(budget.basis).toBe("ceiling");
    const msg = buildVerifyTimeoutMessage({
      sprintN: 2,
      runId: "run-c",
      budget,
      elapsedMs: 3_600_000,
      firedAtMs,
      observation: { events: 3, lastEventAtMs: firedAtMs - 2_000, lastDetail: null },
    });
    expect(msg).toBe(
      "verify stage exceeded its 3600s budget (sprint 2, run run-c) and was aborted after 3600.0s; " +
        "budget = the 3600s CEILING — derived 20000.0s (baseline 1000.0s x 20) was above it; " +
        "observed 3 stage activity event(s), the last one 2.0s before the deadline " +
        '(at 2026-01-01T00:00:08.000Z), reading: ""; ' +
        "cause not diagnosed — only the observations above were measured",
    );
  });

  it("an unarmed (infinite) ceiling is labelled 'none' in the ceiling wording", () => {
    const budget: VerifyBudget = {
      budgetMs: 600_000,
      basis: "ceiling",
      baselineMs: 100_000,
      derivedMs: 2_000_000,
      multiplier: 20,
      floorMs: 600_000,
      ceilingMs: Number.POSITIVE_INFINITY,
    };
    expect(buildVerifyTimeoutMessage({ sprintN: 3, runId: "r", budget, elapsedMs: 1, firedAtMs })).toContain(
      "budget = the none CEILING — derived 2000.0s (baseline 100.0s x 20) was above it",
    );
  });
});

describe("resolveVerifyBudget", () => {
  it("without a flowDir returns the no-baseline floor budget and reads nothing", async () => {
    process.env.MUONROI_SPRINT_VERIFY_TIMEOUT_MS = "700000";
    const budget = await resolveVerifyBudget(undefined, "run-none");
    expect(budget).toEqual({
      baselineMs: null,
      derivedMs: null,
      budgetMs: 700_000,
      basis: "no-baseline",
      multiplier: 20,
      floorMs: 700_000,
      ceilingMs: 3_600_000,
    });
    expect(readBaselineVerifyCostMs).not.toHaveBeenCalled();
  });

  it("derives the budget from the run's baseline file via the dynamic imports", async () => {
    readBaselineVerifyCostMs.mockResolvedValue(60_000);
    const budget = await resolveVerifyBudget("/flow", "run-b");
    expect(readBaselineVerifyCostMs).toHaveBeenCalledWith(verifyBaselinePath("/flow", "run-b"), "run-b");
    expect(budget).toMatchObject({ basis: "baseline-derived", baselineMs: 60_000, budgetMs: 1_200_000 });
  });

  it("falls back to the floor and logs a non-Error failure via String()", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    readBaselineVerifyCostMs.mockRejectedValue("baseline unreadable");
    const budget = await resolveVerifyBudget("/flow", "run-e");
    expect(budget).toMatchObject({ basis: "no-baseline", budgetMs: 600_000 });
    expect(errSpy).toHaveBeenCalledWith(
      "orchestrator",
      "[sprint-runner] could not derive the verify budget — falling back to the floor",
      { runId: "run-e", flowDir: "/flow", error: "baseline unreadable", stack: undefined },
    );
  });
});
