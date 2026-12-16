/**
 * FC4 — cap healthy verify councils per run.
 *
 * flow_verify bought a verify council on every call at standard/heavy depth; F3
 * capped only DEGRADED ones. Now the total number of verify-council attempts per
 * RUN is capped (default 3, env MUONROI_FLOW_VERIFY_COUNCIL_CAP, planning config
 * `workflow.verify_council_cap`). The counter lives in the run's own on-disk state
 * (next to VERIFY.md), so it survives new messages and resumes; a new PLAN.md
 * starts a new run. At the cap no further council is bought, and the newest
 * council's verdict is carried: a `revise` is never turned into a recorded pass.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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
import { readVerifyCouncilState, writeVerifyCouncilState } from "../verify-council-state.js";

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

  const verdictDebate = (verdict: string, concerns: string[]) =>
    vi.fn(async () => ({
      synthesis: `\`\`\`council-verdict\n${JSON.stringify({ verdict, concerns, evidence: [] })}\n\`\`\``,
    }));
  /** A HEALTHY council (not degraded) that keeps asking for revisions. */
  const healthyRevise = () => verdictDebate("revise", ["Add a regression test"]);

  /**
   * A fresh tool registry AND a fresh plan-review budget on every call: this is
   * what a new user-typed message (the orchestrator resets its allowance) or a
   * resumed process does. Nothing but the run's on-disk state can carry the counter.
   */
  function verifier(runDebate = healthyRevise()) {
    const verify = async (args: { passed: boolean; evidence?: string } = { passed: true, evidence: "bun test ok" }) => {
      const budget: PlanReviewBudget = { used: 0, max: 3 };
      const tools = createBuiltinTools(bash, "agent", {
        modelId: "test-model",
        depthTier: "heavy",
        runDebate,
        planReviewBudget: budget,
      });
      return JSON.parse(String(await tools.flow_verify!.execute!(args, { toolCallId: "verify", messages: [] })));
    };
    return { verify, runDebate };
  }
  const verifyMd = () => readFileSync(planningArtifact(cwd, "VERIFY.md"), "utf8");

  it("at the cap a council `revise` is NEVER turned into a recorded pass: its concerns stay open", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 1; i <= 3; i++) {
      const out = await verify();
      expect(out.passed).toBe(false);
      expect(out.verifyCouncilCap).toBeUndefined();
    }
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(readVerifyCouncilState(cwd).runs).toBe(3);

    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(capped).toMatchObject({
      passed: false,
      councilConcerns: ["Add a regression test"],
      nextAction: "proceed_with_open_items",
      verifyCouncilCap: { count: 3, cap: 3 },
    });
    expect(capped.message).toContain("Verify-council cap reached (3/3)");
    expect(capped.message).toContain("NOT converted into a pass");
    expect(verifyMd()).toContain("verdict: fail");
    expect(verifyMd()).not.toContain("verdict: pass");
    expect(verifyMd()).toContain("Add a regression test");
    expect(verifyMd()).toContain("Verify-council cap reached (3/3)");
  });

  it("under the `stop` exhaustion policy the cap records no pass and says stop_and_report", async () => {
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(capped).toMatchObject({
      passed: false,
      nextAction: "stop_and_report",
      councilConcerns: ["Add a regression test"],
    });
    expect(verifyMd()).toContain("verdict: fail");
  });

  it("a council that PASSED is carried at the cap under `proceed`, but never under `stop`", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    const proceed = verifier(verdictDebate("approve", []));
    expect((await proceed.verify()).passed).toBe(true);
    const carried = await proceed.verify();
    expect(proceed.runDebate).toHaveBeenCalledTimes(1);
    expect(carried).toMatchObject({ passed: true, nextAction: "proceed", verifyCouncilCap: { count: 1, cap: 1 } });

    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    const stopped = await proceed.verify();
    expect(stopped).toMatchObject({ passed: false, nextAction: "stop_and_report" });
    expect(verifyMd()).toContain("verdict: fail");
  });

  it("the counter survives a new message / restart: fresh tools and a fresh budget each call, state is on disk", async () => {
    const { verify, runDebate } = verifier();
    await verify();
    await verify();
    expect(JSON.parse(readFileSync(planningArtifact(cwd, "VERIFY-COUNCIL-STATE.json"), "utf8")).runs).toBe(2);
    await verify();
    expect((await verify()).verifyCouncilCap).toEqual({ count: 3, cap: 3 });
    expect(runDebate).toHaveBeenCalledTimes(3);
  });

  const planTools = (runDebate: ReturnType<typeof healthyRevise>) =>
    createBuiltinTools(bash, "agent", { modelId: "test-model", depthTier: "heavy", runDebate });
  const writePlan = (tools: ReturnType<typeof planTools>, body: string) =>
    tools.flow_plan!.execute!({ body }, { toolCallId: "plan", messages: [] });

  it("the counter is bound to the PLAN: a flow_plan with the SAME body keeps it (no +3 councils for a rewrite)", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    const planBody = readFileSync(planningArtifact(cwd, "PLAN.md"), "utf8");
    await writePlan(planTools(runDebate), planBody);
    expect(readVerifyCouncilState(cwd).runs).toBe(3);
    expect((await verify()).verifyCouncilCap).toEqual({ count: 3, cap: 3 });
    expect(runDebate).toHaveBeenCalledTimes(3);
  });

  it("a CHANGED plan gets a fresh counter and no verdict carried from the old one", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    await writePlan(planTools(runDebate), "# New plan\n1. Do it");
    const state = readVerifyCouncilState(cwd);
    expect(state.runs).toBe(0);
    expect(state.last).toBeUndefined();
    expect((await verify()).verifyCouncilCap).toBeUndefined();
    expect(runDebate).toHaveBeenCalledTimes(4);
  });

  it("run A (revise, revise, pass) then run B on a plan written WITHOUT flow_plan: B's first verify buys a council, never a no-council pass", async () => {
    let call = 0;
    // Run A: revise, revise, approve. Run B's first council: revise.
    const runDebate = vi.fn(async () => {
      call += 1;
      const approve = call === 3;
      return {
        synthesis: `\`\`\`council-verdict\n${JSON.stringify({ verdict: approve ? "approve" : "revise", concerns: approve ? [] : ["Needs work"], evidence: [] })}\n\`\`\``,
      };
    });
    const { verify } = verifier(runDebate);
    expect((await verify()).passed).toBe(false);
    expect((await verify()).passed).toBe(false);
    expect((await verify()).passed).toBe(true);
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 3, last: { verdict: "pass" } });

    // The /council planner and the amend path write PLAN.md directly (no flow_plan call).
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Run B\n1. Something else entirely\n");
    const first = await verify();
    expect(runDebate).toHaveBeenCalledTimes(4);
    expect(first.verifyCouncilCap).toBeUndefined();
    expect(first.passed).toBe(false);
    expect(verifyMd()).toContain("verdict: fail");
  });

  it("with NO plan on record, a council pass is never carried by the cap", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    rmSync(planningArtifact(cwd, "PLAN.md"), { force: true });
    const { verify, runDebate } = verifier(verdictDebate("approve", []));
    expect((await verify()).passed).toBe(true);
    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(1);
    expect(capped).toMatchObject({ passed: false, verifyCouncilCap: { count: 1, cap: 1 } });
    expect(capped.councilConcerns[0]).toContain("No PLAN.md is on record");
    expect(verifyMd()).toContain("verdict: fail");
  });

  it("under `stop` with a newest council PASS the wording says why no pass is recorded (not 'without itemised concerns')", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    const { verify } = verifier(verdictDebate("approve", []));
    await verify();
    const capped = await verify();
    expect(capped).toMatchObject({ passed: false, nextAction: "stop_and_report" });
    expect(capped.councilConcerns[0]).toContain("exhaustion policy is stop");
    expect(capped.councilConcerns[0]).not.toContain("without itemised concerns");
    expect(capped.message).not.toContain("NOT converted into a pass");
    expect(capped.message).toContain("that pass is not re-recorded");
  });

  it("fails CLOSED when the counter cannot be persisted: no council is bought, no pass is recorded", async () => {
    // A directory where the state file should be: unreadable AND unwritable.
    mkdirSync(planningArtifact(cwd, "VERIFY-COUNCIL-STATE.json"), { recursive: true });
    const { verify, runDebate } = verifier();
    const out = await verify();
    expect(runDebate).not.toHaveBeenCalled();
    expect(out).toMatchObject({ passed: false, nextAction: "proceed_with_open_items" });
    expect(out.message).toContain("Verify-council cap reached");
    expect(out.message).toContain("fails closed");
    expect(out.councilConcerns[0]).toContain("could not be persisted");
    expect(verifyMd()).toContain("verdict: fail");
  });

  it("writeVerifyCouncilState creates a missing planning directory", () => {
    const bare = mkdtempSync(join(tmpdir(), "verify-state-bare-"));
    try {
      expect(writeVerifyCouncilState(bare, { runs: 1 })).toBe(true);
      expect(readVerifyCouncilState(bare).runs).toBe(1);
    } finally {
      rmSync(bare, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("a capped flow_verify repeating itself does not rewrite VERIFY.md (its mtime is the autopilot's progress signal)", async () => {
    const { verify } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    const first = await verify();
    expect(first.verifyCouncilCap).toBeDefined();
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(planningArtifact(cwd, "VERIFY.md"), old, old);
    const before = statSync(planningArtifact(cwd, "VERIFY.md")).mtimeMs;
    const second = await verify();
    expect(second.verifyCouncilCap).toBeDefined();
    expect(statSync(planningArtifact(cwd, "VERIFY.md")).mtimeMs).toBe(before);
  });

  it("env lowers the cap", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    const { verify, runDebate } = verifier();
    expect((await verify()).passed).toBe(false);
    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(1);
    expect(capped.verifyCouncilCap).toEqual({ count: 1, cap: 1 });
    expect(capped.passed).toBe(false);
  });

  it("counts a degraded attempt too, but the F3 degraded cap still ends in stop_and_report first", async () => {
    const degraded = vi.fn(async () => ({
      synthesis: '```council-verdict\n{"verdict":"approve","concerns":[]}\n```',
      degraded: [{ phase: "panel_select", reason: "quota", severity: "degraded" as const }],
    }));
    const budget: PlanReviewBudget = { used: 0, max: 3 };
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      depthTier: "heavy",
      runDebate: degraded as never,
      planReviewBudget: budget,
    });
    const verify = async () =>
      JSON.parse(
        String(
          await tools.flow_verify!.execute!(
            { passed: true, evidence: "bun test ok" },
            { toolCallId: "v", messages: [] },
          ),
        ),
      );
    await verify();
    const second = await verify();
    expect(second).toMatchObject({ passed: false, nextAction: "stop_and_report" });
    expect(readVerifyCouncilState(cwd).runs).toBe(2);
    expect(second.verifyCouncilCap).toBeUndefined();
  });

  it("a failing floor never buys a council and never trips the cap", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    const out = await verify({ passed: false });
    expect(out.passed).toBe(false);
    expect(out.verifyCouncilCap).toBeUndefined();
    expect(runDebate).toHaveBeenCalledTimes(3);
  });

  it("shows the verify council's cost line and budget stop in the result and VERIFY.md (a budget stop is not degraded)", async () => {
    const runDebate = vi.fn(async () => ({
      synthesis: '```council-verdict\n{"verdict":"revise","concerns":["x"],"evidence":[]}\n```',
      cost: { usd: 1.234, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 10, byPhase: {} },
      budgetStop: { atUsd: 2.6, budgetUsd: 2.5, skipped: ["mid_research"] },
    }));
    const { verify } = verifier(runDebate as never);
    const out = await verify();
    expect(out.councilCost).toContain("Council cost: $1.23 (cache 50%)");
    expect(out.councilBudgetStop).toMatchObject({ skipped: ["mid_research"] });
    expect(out.degradedVerifyRuns).toBeUndefined();
    expect(verifyMd()).toContain("Council cost: $1.23 (cache 50%)");
    expect(verifyMd()).toContain("skipped (mid_research)");
  });
});
