/**
 * FC3 (I4) — a plan review that ran under a council budget stop records it where
 * admission and the round ledger can see it: PLAN-REVIEW.md, PLAN-VERIFY.md, the
 * review-round history and the result. A budget stop is NOT degraded — the verdict
 * stands and the review counts as a round.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leader from "../../council/leader.js";
import { loadCatalog } from "../../models/registry.js";
import { ensurePlanningWorkspace } from "../config-bridge.js";
import { planningArtifact } from "../paths.js";
import { runPlanCouncil } from "../plan-council.js";
import { readReviewRounds } from "../plan-review-convergence.js";
import { canExecute } from "../workflow-engine.js";

const PLAN = "# Plan\n1. Edit src/foo.ts\n2. Acceptance: bun test passes\n";
const APPROVE = '```council-verdict\n{"verdict":"approve","concerns":[],"evidence":["PLAN.md"]}\n```';
const COST = { usd: 1.234, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 10, byPhase: {} };
const BUDGET_STOP = { atUsd: 2.6, budgetUsd: 2.5, skipped: ["mid_research", "grounding_verify"] };

describe("plan review under a council budget stop", () => {
  let tmp: string;
  beforeAll(async () => {
    await loadCatalog();
  });
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pc-budget-"));
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), PLAN, "utf8");
    vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-model" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("records the skipped steps and the cost line on the review, the verdict file and the round ledger — and still admits", async () => {
    const result = await runPlanCouncil({
      cwd: tmp,
      sessionModelId: "test-model",
      depth: "standard",
      runDebate: async () => ({ synthesis: APPROVE, cost: COST, budgetStop: BUDGET_STOP }),
    });
    expect(result.verdict).toBe("pass");
    expect(result.degraded).toBeUndefined();
    expect(result.councilCost).toContain("Council cost: $1.23 (cache 50%)");
    expect(result.budgetStop).toEqual(BUDGET_STOP);
    expect(canExecute(tmp, "standard").allowed).toBe(true);

    const review = readFileSync(planningArtifact(tmp, "PLAN-REVIEW.md"), "utf8");
    expect(review).toContain("Council cost: $1.23 (cache 50%)");
    expect(review).toContain("optional steps skipped (mid_research, grounding_verify)");
    const verify = readFileSync(planningArtifact(tmp, "PLAN-VERIFY.md"), "utf8");
    expect(verify).toContain("councilBudgetStop: mid_research, grounding_verify");
    expect(verify).not.toContain("verdict: degraded");

    const round = readReviewRounds(tmp).rounds.at(-1)!;
    expect(round.budgetStop).toEqual(BUDGET_STOP);
    expect(round.degraded).toBeUndefined();
  });

  it("a review with no budget stop writes none of that, and a plain-string debate is unchanged", async () => {
    const result = await runPlanCouncil({
      cwd: tmp,
      sessionModelId: "test-model",
      depth: "standard",
      runDebate: async () => APPROVE,
    });
    expect(result.verdict).toBe("pass");
    expect(result.councilCost).toBeUndefined();
    expect(readFileSync(planningArtifact(tmp, "PLAN-VERIFY.md"), "utf8")).not.toContain("councilBudgetStop");
    expect(readReviewRounds(tmp).rounds.at(-1)?.budgetStop).toBeUndefined();
  });
});
