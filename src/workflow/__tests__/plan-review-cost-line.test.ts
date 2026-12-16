/**
 * FC3 (I4) — the plan-review TOOL RESULT shows the council's cost line, on both paths:
 *  - inline `flow_plan_review` (the council runs inside the call);
 *  - the async completed path (a background council's record is read back: its cost and
 *    budget stop travel on `CompletedPlanReview` so admission and the ledger record them
 *    on the main TUI path too).
 * A budget stop is NOT degraded: the verdict stands.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leader from "../../council/leader.js";
import { loadCatalog } from "../../models/registry.js";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import type { CompletedPlanReview } from "../async-plan-review.js";
import { ensurePlanningWorkspace } from "../config-bridge.js";
import { planningArtifact } from "../paths.js";
import { readReviewRounds } from "../plan-review-convergence.js";

const APPROVE = '```council-verdict\n{"verdict":"approve","concerns":[],"evidence":["PLAN.md"]}\n```';
const COST = { usd: 1.234, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 10, byPhase: {} };
const BUDGET_STOP = { atUsd: 2.6, budgetUsd: 2.5, skipped: ["mid_research", "round_extension"] };

describe("plan-review tool result carries the council cost line", () => {
  let cwd: string;
  let bash: BashTool;
  const prior = process.env.MUONROI_FLOW_NATIVE;
  beforeAll(async () => {
    await loadCatalog();
  });
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "plan-review-cost-"));
    bash = new BashTool(cwd);
    process.env.MUONROI_FLOW_NATIVE = "1";
    vi.stubEnv("MUONROI_FLOW_RUN_ANCHOR", "0");
    ensurePlanningWorkspace(cwd, "test-model");
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Plan\n1. Edit src/a.ts\n2. Acceptance: bun test passes\n");
    vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-model" });
  });
  afterEach(async () => {
    await bash.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (prior === undefined) delete process.env.MUONROI_FLOW_NATIVE;
    else process.env.MUONROI_FLOW_NATIVE = prior;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("inline: flow_plan_review shows `councilCost` and the budget stop; the plan is still admitted", async () => {
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: (async () => ({ synthesis: APPROVE, cost: COST, budgetStop: BUDGET_STOP })) as never,
    });
    const out = JSON.parse(String(await tools.flow_plan_review!.execute!({}, { toolCallId: "r", messages: [] })));
    expect(out.councilCost).toContain("Council cost: $1.23 (cache 50%)");
    expect(out.councilBudgetStop).toEqual(BUDGET_STOP);
    expect(out.planVerified).toBe(true);
    expect(out.degraded).toBeUndefined();
  });

  it("async completed path: the background council's cost + budget stop reach the result, PLAN-VERIFY and the round ledger", async () => {
    const completed: CompletedPlanReview = {
      synthesis: APPROVE,
      binding: { depth: "heavy", revisionCycle: 0, planningRoot: cwd, inputsDigest: "d" },
      assertCurrent: () => {},
      cost: COST,
      budgetStop: BUDGET_STOP,
    };
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      executionRole: "orchestrator",
      depthTier: "heavy",
      startPlanReview: (async () => ({ success: true, output: "queued" })) as never,
      readPlanReview: async () => completed,
    });
    const out = JSON.parse(
      String(
        await tools.flow_plan_review!.execute!(
          {
            action: "complete",
            jobId: "job-1",
            resultVersion: "v1",
            assessment: "Read the dossier; no open findings.",
          },
          { toolCallId: "c", messages: [] },
        ),
      ),
    );
    expect(out.councilCost).toContain("Council cost: $1.23 (cache 50%)");
    expect(out.councilBudgetStop).toEqual(BUDGET_STOP);
    expect(out.degraded).toBeUndefined();
    expect(readFileSync(planningArtifact(cwd, "PLAN-VERIFY.md"), "utf8")).toContain(
      "councilBudgetStop: mid_research, round_extension",
    );
    expect(readReviewRounds(cwd).rounds.at(-1)?.budgetStop).toEqual(BUDGET_STOP);
  });

  it("a review whose council reported nothing adds no cost fields", async () => {
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: (async () => APPROVE) as never,
    });
    const out = JSON.parse(String(await tools.flow_plan_review!.execute!({}, { toolCallId: "r", messages: [] })));
    expect(out.councilCost).toBeUndefined();
    expect(out.councilBudgetStop).toBeUndefined();
  });
});
