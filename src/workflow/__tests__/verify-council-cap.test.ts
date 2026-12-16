/**
 * FC4 — cap healthy verify councils per run.
 *
 * flow_verify bought a verify council on every call at standard/heavy depth; F3
 * capped only DEGRADED ones. Now the total number of verify-council attempts per
 * run is capped (default 3, env MUONROI_FLOW_VERIFY_COUNCIL_CAP, planning config
 * `workflow.verify_council_cap`). At the cap no further council is bought: the
 * verification is recorded from the executed-check evidence, and the result says
 * `Verify-council cap reached (N/N)` with a next action that mirrors the plan-review
 * exhaustion policy. The counter lives on the plan-review budget (same lifetime).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leader from "../../council/leader.js";
import { loadCatalog } from "../../models/registry.js";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import { ensurePlanningWorkspace } from "../config-bridge.js";
import { planningArtifact } from "../paths.js";
import {
  DEFAULT_FLOW_VERIFY_COUNCIL_CAP,
  type PlanReviewBudget,
  resolveFlowVerifyCouncilCap,
} from "../review-budget.js";

describe("resolveFlowVerifyCouncilCap", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "verify-cap-resolve-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("defaults to 3", () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "");
    expect(DEFAULT_FLOW_VERIFY_COUNCIL_CAP).toBe(3);
    expect(resolveFlowVerifyCouncilCap(cwd)).toBe(3);
  });

  it("env wins; junk and sub-1 values fall through", () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "5");
    expect(resolveFlowVerifyCouncilCap(cwd)).toBe(5);
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "0");
    expect(resolveFlowVerifyCouncilCap(cwd)).toBe(3);
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "many");
    expect(resolveFlowVerifyCouncilCap(cwd)).toBe(3);
  });

  it("reads planning config workflow.verify_council_cap when env is unset", () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "");
    mkdirSync(join(cwd, ".planning"), { recursive: true });
    writeFileSync(join(cwd, ".planning", "config.json"), JSON.stringify({ workflow: { verify_council_cap: 2 } }));
    expect(resolveFlowVerifyCouncilCap(cwd)).toBe(2);
  });
});

describe("flow_verify verify-council cap", () => {
  let cwd: string;
  let bash: BashTool;
  const prior = process.env.MUONROI_FLOW_NATIVE;
  beforeAll(async () => {
    await loadCatalog();
  });
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "verify-cap-"));
    bash = new BashTool(cwd);
    process.env.MUONROI_FLOW_NATIVE = "1";
    vi.stubEnv("MUONROI_FLOW_RUN_ANCHOR", "0");
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "");
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "");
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

  /** A HEALTHY council (not degraded) that keeps asking for revisions. */
  const healthyRevise = () =>
    vi.fn(async () => ({
      synthesis: '```council-verdict\n{"verdict":"revise","concerns":["Add a regression test"],"evidence":[]}\n```',
    }));

  function setup(budget: PlanReviewBudget, runDebate = healthyRevise()) {
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      depthTier: "heavy",
      runDebate,
      planReviewBudget: budget,
    });
    const verify = async () =>
      JSON.parse(
        String(
          await tools.flow_verify!.execute!(
            { passed: true, evidence: "bun test: 12 passed" },
            { toolCallId: "verify", messages: [] },
          ),
        ),
      );
    return { verify, runDebate };
  }

  it("buys councils up to the cap, then records from executed evidence and says why (default policy: proceed)", async () => {
    const budget: PlanReviewBudget = { used: 0, max: 3 };
    const { verify, runDebate } = setup(budget);
    for (let i = 1; i <= 3; i++) {
      const out = await verify();
      expect(out.passed).toBe(false);
      expect(out.verifyCouncilCap).toBeUndefined();
    }
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(budget.verifyCouncilRuns).toBe(3);

    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(capped).toMatchObject({ passed: true, nextAction: "proceed", verifyCouncilCap: { count: 3, cap: 3 } });
    expect(capped.message).toContain("Verify-council cap reached (3/3)");
    expect(capped.councilConcerns).toEqual([]);
    expect(readFileSync(planningArtifact(cwd, "VERIFY.md"), "utf8")).toContain("verdict: pass");
    expect(readFileSync(planningArtifact(cwd, "VERIFY.md"), "utf8")).toContain("Verify-council cap reached (3/3)");
  });

  it("the next action mirrors the plan-review exhaustion policy: stop → stop_and_report", async () => {
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    const { verify, runDebate } = setup({ used: 0, max: 3, verifyCouncilRuns: 3 });
    const capped = await verify();
    expect(runDebate).not.toHaveBeenCalled();
    expect(capped).toMatchObject({
      passed: true,
      nextAction: "stop_and_report",
      verifyCouncilCap: { count: 3, cap: 3 },
    });
    expect(capped.message).toContain("Verify-council cap reached (3/3)");
  });

  it("a counter already on the budget (resumed run) is honoured; env lowers the cap", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    const budget: PlanReviewBudget = { used: 0, max: 3 };
    const { verify, runDebate } = setup(budget);
    expect((await verify()).passed).toBe(false);
    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(1);
    expect(capped.verifyCouncilCap).toEqual({ count: 1, cap: 1 });
    expect(capped.message).toContain("Verify-council cap reached (1/1)");
  });

  it("counts a degraded attempt too, but the F3 degraded cap still ends in stop_and_report first", async () => {
    const degraded = vi.fn(async () => ({
      synthesis: '```council-verdict\n{"verdict":"approve","concerns":[]}\n```',
      degraded: [{ phase: "panel_select", reason: "quota", severity: "degraded" as const }],
    }));
    const budget: PlanReviewBudget = { used: 0, max: 3 };
    const { verify } = setup(budget, degraded as never);
    await verify();
    const second = await verify();
    expect(second).toMatchObject({ passed: false, nextAction: "stop_and_report" });
    expect(budget.verifyCouncilRuns).toBe(2);
    expect(second.verifyCouncilCap).toBeUndefined();
  });

  it("a failing floor never buys a council and never trips the cap", async () => {
    const budget: PlanReviewBudget = { used: 0, max: 3, verifyCouncilRuns: 3 };
    const { runDebate } = setup(budget);
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      depthTier: "heavy",
      runDebate,
      planReviewBudget: budget,
    });
    const out = JSON.parse(
      String(await tools.flow_verify!.execute!({ passed: false }, { toolCallId: "v", messages: [] })),
    );
    expect(out.passed).toBe(false);
    expect(out.verifyCouncilCap).toBeUndefined();
    expect(runDebate).not.toHaveBeenCalled();
  });
});
