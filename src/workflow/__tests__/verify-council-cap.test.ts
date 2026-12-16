/**
 * FC4 — cap healthy verify councils per run.
 *
 * flow_verify bought a verify council on every call at standard/heavy depth; F3
 * capped only DEGRADED ones. Now the total number of verify-council attempts per
 * RUN is capped (default 3, env MUONROI_FLOW_VERIFY_COUNCIL_CAP, planning config
 * `workflow.verify_council_cap`). The counter lives in the run's own on-disk state
 * (next to VERIFY.md), so it survives new messages and resumes; a new plan
 * ADMISSION (a plan-review pass or host settlement) starts a new run (R39).
 * Without any admission on record the counter is bucketed by the PLAN.md digest. At the cap no further council is bought, and the newest
 * council's verdict is carried: a `revise` is never turned into a recorded pass.
 */
import { createHash } from "node:crypto";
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
import { currentPlanDigest, PLAN_REVIEW_ROUNDS, recordReviewRound } from "../plan-review-convergence.js";
import {
  DEFAULT_FLOW_VERIFY_COUNCIL_CAP,
  type PlanReviewBudget,
  resolveFlowVerifyCouncilCap,
} from "../review-budget.js";
import { newestPlanAdmission, readVerifyCouncilState, writeVerifyCouncilState } from "../verify-council-state.js";
import { setStateField } from "../workflow-engine.js";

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
    setStateField(cwd, "Plan Verified", "yes");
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

  /** The review-round ledger admits exactly the plan on disk now (a council pass for its digest). */
  const admitCurrentPlan = (verdict: "pass" | "revise" = "pass", settled = false) =>
    recordReviewRound(cwd, {
      reviewId: `admit-${Math.random().toString(36).slice(2)}`,
      planDigest: currentPlanDigest(cwd),
      verdict,
      openBlocking: [],
      ...(settled ? { settled: { reason: "budget_exhausted" as const, at: new Date().toISOString() } } : {}),
    });

  it("a CHANGED plan that plan review ADMITTED gets a fresh counter and no verdict carried from the old one", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    await writePlan(planTools(runDebate), "# New plan\n1. Do it");
    admitCurrentPlan();
    const state = readVerifyCouncilState(cwd);
    expect(state.runs).toBe(0);
    expect(state.last).toBeUndefined();
    expect((await verify()).verifyCouncilCap).toBeUndefined();
    expect(runDebate).toHaveBeenCalledTimes(4);
  });

  it("no admission on record: a host-SETTLED round starts a new run; later edits carry its counter", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    // The plan changes and the host settles that plan: a new run.
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Settled plan\n1. Do it\n");
    admitCurrentPlan("revise", true);
    expect(readVerifyCouncilState(cwd).runs).toBe(0);
    for (let i = 0; i < 3; i++) await verify();
    expect(readVerifyCouncilState(cwd).runs).toBe(3);
    // The plan changes again without a new admission: the counter carries (R39).
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Yet another\n1. Different again\n");
    expect(readVerifyCouncilState(cwd).runs).toBe(3);
    expect(runDebate).toHaveBeenCalledTimes(6);
  });

  it("no admission on record: a RAW PLAN.md edit after 3 councils buys NO 4th council: the verdict is dropped, the verify fails and says to re-run plan review", async () => {
    const { verify, runDebate } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    // phase ticks (plan-execution), the amend path and write_file/edit_file all write PLAN.md directly.
    writeFileSync(
      planningArtifact(cwd, "PLAN.md"),
      `${readFileSync(planningArtifact(cwd, "PLAN.md"), "utf8")}- [x] 1\n`,
    );
    const state = readVerifyCouncilState(cwd);
    expect(state.runs).toBe(3);
    expect(state.last).toBeUndefined();
    const out = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ passed: false, verifyCouncilCap: { count: 3, cap: 3 } });
    expect(out.councilConcerns[0]).toContain("No verify council verdict is on record for this plan");
    expect(out.councilConcerns[0]).toContain("Re-run plan review");
    expect(verifyMd()).toContain("verdict: fail");
    expect(verifyMd()).not.toContain("verdict: pass");
  });

  it("no admission on record: a phase-tick rewrite BELOW the cap keeps the counter and still buys councils normally", async () => {
    const { verify, runDebate } = verifier();
    await verify();
    writeFileSync(
      planningArtifact(cwd, "PLAN.md"),
      `${readFileSync(planningArtifact(cwd, "PLAN.md"), "utf8")}- [x] 1\n`,
    );
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1 });
    const second = await verify();
    expect(runDebate).toHaveBeenCalledTimes(2);
    expect(second.verifyCouncilCap).toBeUndefined();
    expect(readVerifyCouncilState(cwd).runs).toBe(2);
  });

  it("run A (revise, revise, pass) then an unadmitted raw rewrite: no 4th council and never a no-council pass", async () => {
    let call = 0;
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
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(first.passed).toBe(false);
    expect(verifyMd()).toContain("verdict: fail");

    // Once plan review admits run B's plan it is a new run: councils are bought again.
    admitCurrentPlan();
    const second = await verify();
    expect(runDebate).toHaveBeenCalledTimes(4);
    expect(second.verifyCouncilCap).toBeUndefined();
    expect(second.passed).toBe(false);
  });

  it("a PLAN.md change DURING the council does not file the old plan's count under the new digest", async () => {
    const runDebate = vi.fn(async () => {
      writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Edited while the council ran\n");
      return {
        synthesis: '```council-verdict\n{"verdict":"approve","concerns":[],"evidence":[]}\n```',
      };
    });
    const planBefore = readFileSync(planningArtifact(cwd, "PLAN.md"), "utf8");
    const { verify } = verifier(runDebate as never);
    await verify();
    const filed = JSON.parse(readFileSync(planningArtifact(cwd, "VERIFY-COUNCIL-STATE.json"), "utf8"));
    expect(filed.planDigest).toBe(createHash("sha256").update(planBefore.trim()).digest("hex"));
    expect(filed.planDigest).not.toBe(currentPlanDigest(cwd));
    // The changed plan is unadmitted: attempts carry, the old plan's verdict does not.
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1 });
    expect(readVerifyCouncilState(cwd).last).toBeUndefined();
  });

  // ── Fix round 4 (R39): the counter is keyed on the plan ADMISSION EVENT, not on PLAN.md bytes.
  /** Record a plan-review round for the PLAN.md on disk now, with a known identity. */
  const reviewRound = (
    reviewId: string,
    verdict: "pass" | "revise",
    extra: { settled?: boolean; degraded?: boolean } = {},
  ) =>
    recordReviewRound(cwd, {
      reviewId,
      planDigest: currentPlanDigest(cwd),
      verdict,
      openBlocking: [],
      ...(extra.settled ? { settled: { reason: "budget_exhausted" as const, at: new Date().toISOString() } } : {}),
      ...(extra.degraded ? { degraded: { phases: ["panel_select"] } } : {}),
    });
  const tick = () =>
    writeFileSync(
      planningArtifact(cwd, "PLAN.md"),
      `${readFileSync(planningArtifact(cwd, "PLAN.md"), "utf8")}- [x] ${Math.random().toString(36).slice(2)}\n`,
    );

  it("R39 — reverting PLAN.md to a PREVIOUSLY admitted digest after 3 councils does not reset the counter", async () => {
    const { verify, runDebate } = verifier();
    const planA = readFileSync(planningArtifact(cwd, "PLAN.md"), "utf8");
    reviewRound("review-a", "pass");
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Plan B\n1. Edit src/b.ts\n");
    reviewRound("review-b", "pass");
    for (let i = 0; i < 3; i++) await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    // Flip-flop back to plan A, whose digest the ledger once admitted.
    writeFileSync(planningArtifact(cwd, "PLAN.md"), planA);
    expect(readVerifyCouncilState(cwd).runs).toBe(3);
    const out = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ passed: false, verifyCouncilCap: { count: 3, cap: 3 } });
  });

  it("R39 — run B's admission gives a fresh counter even though phase ticks changed PLAN.md before its first flow_verify; later ticks do not reset it", async () => {
    const { verify, runDebate } = verifier();
    reviewRound("review-run-a", "pass");
    for (let i = 0; i < 3; i++) await verify();
    expect(readVerifyCouncilState(cwd).runs).toBe(3);

    // Run B: a new plan, reviewed and passed (a new admission event) ...
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Run B\n1. Edit src/b.ts\n");
    reviewRound("review-run-b", "pass");
    // ... and plan-execution ticks a phase before the first flow_verify.
    tick();
    const first = await verify();
    expect(runDebate).toHaveBeenCalledTimes(4);
    expect(first.verifyCouncilCap).toBeUndefined();
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1, last: { verdict: "revise" } });

    // Later ticks neither reset the counter nor drop the verdict.
    tick();
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1, last: { verdict: "revise" } });
    await verify();
    tick();
    await verify();
    tick();
    const capped = await verify();
    expect(runDebate).toHaveBeenCalledTimes(6);
    expect(capped).toMatchObject({ passed: false, verifyCouncilCap: { count: 3, cap: 3 } });
  });

  it("R39 — a raw PLAN.md edit WITHOUT review at the cap buys no 4th council: the admission's verdict and concerns stand, the verify fails", async () => {
    const { verify, runDebate } = verifier();
    reviewRound("review-admit", "pass");
    for (let i = 0; i < 3; i++) await verify();
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Rewritten by hand\n1. Anything\n");
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 3, last: { verdict: "revise" } });
    const out = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({
      passed: false,
      councilConcerns: ["Add a regression test"],
      verifyCouncilCap: { count: 3, cap: 3 },
    });
    expect(verifyMd()).toContain("verdict: fail");
    // A later REVISE review is not an admission either.
    reviewRound("review-not-admitted", "revise");
    expect(readVerifyCouncilState(cwd).runs).toBe(3);
    // A degraded council's round never admits, even one carrying "pass".
    reviewRound("review-degraded", "pass", { degraded: true });
    expect(readVerifyCouncilState(cwd).runs).toBe(3);
    await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
  });

  it("R39 — a host SETTLEMENT is an admission event: fresh counter once, then edits carry it", async () => {
    const { verify, runDebate } = verifier();
    reviewRound("review-1", "pass");
    for (let i = 0; i < 3; i++) await verify();
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Settled plan\n1. Do it\n");
    reviewRound("review-2", "revise", { settled: true });
    expect(readVerifyCouncilState(cwd).runs).toBe(0);
    await verify();
    tick();
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1, last: { verdict: "revise" } });
    expect(runDebate).toHaveBeenCalledTimes(4);
  });

  it("R39 — with NO admitted round in the ledger the counter falls back to the digest bucket (a verdict never crosses digests)", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    const { verify, runDebate } = verifier(verdictDebate("approve", []));
    reviewRound("review-revise-only", "revise");
    setStateField(cwd, "Plan Verified", "yes");
    expect((await verify()).passed).toBe(true);
    // Same digest: the pass is carried at the cap (policy proceed).
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1, last: { verdict: "pass" } });
    expect(await verify()).toMatchObject({ passed: true, verifyCouncilCap: { count: 1, cap: 1 } });
    // Changed digest without admission: attempts carry, the pass does not.
    tick();
    const state = readVerifyCouncilState(cwd);
    expect(state.runs).toBe(1);
    expect(state.last).toBeUndefined();
    const out = await verify();
    expect(runDebate).toHaveBeenCalledTimes(1);
    expect(out.passed).toBe(false);
  });

  it("N3 — at the cap with no verdict on record the message and nextAction both say re-run plan review (not 'proceed with the open concerns')", async () => {
    const { verify } = verifier();
    for (let i = 0; i < 3; i++) await verify();
    tick();
    const out = await verify();
    expect(out).toMatchObject({
      passed: false,
      nextAction: "rerun_plan_review",
      verifyCouncilCap: { count: 3, cap: 3 },
    });
    expect(out.councilConcerns[0]).toContain("Re-run plan review");
    expect(out.message).toContain("Re-run plan review");
    expect(out.message).not.toContain("Proceed with the open concerns");
    expect(verifyMd()).not.toContain("Proceed with the open concerns");

    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    const stopped = await verify();
    expect(stopped).toMatchObject({ passed: false, nextAction: "stop_and_report" });
    expect(stopped.message).toContain("Stop and report");
    expect(stopped.message).not.toContain("Proceed with the open concerns");
  });

  // ── Fix round 5
  it("R5 — a previous run's PASS is NOT carried onto a new plan nobody reviewed (flow_plan sets Plan Verified: no)", async () => {
    vi.stubEnv("MUONROI_FLOW_VERIFY_COUNCIL_CAP", "1");
    const { verify, runDebate } = verifier(verdictDebate("approve", []));
    reviewRound("review-run-a", "pass");
    setStateField(cwd, "Plan Verified", "yes");
    expect((await verify()).passed).toBe(true);
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 1, last: { verdict: "pass" } });

    // A new plan is written; no plan review admits it.
    await writePlan(planTools(runDebate), "# Run B\n1. Something nobody reviewed\n");
    const out = await verify();
    expect(runDebate).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ passed: false, verifyCouncilCap: { count: 1, cap: 1 } });
    expect(out.nextAction).not.toBe("proceed");
    expect(out.councilConcerns[0]).toContain("Plan Verified");
    expect(verifyMd()).toContain("verdict: fail");
    expect(verifyMd()).not.toContain("verdict: pass");
  });

  it("R5 Minor A — admission mode, no verdict at the cap (councils threw / crash): admission wording and stop_and_report", async () => {
    reviewRound("review-admit", "pass");
    // Three attempts were counted for this admission, none recorded a verdict.
    writeVerifyCouncilState(cwd, {
      planDigest: currentPlanDigest(cwd),
      admission: newestPlanAdmission(cwd),
      runs: 3,
    });
    const { verify, runDebate } = verifier();
    const out = await verify();
    expect(runDebate).not.toHaveBeenCalled();
    expect(out).toMatchObject({ passed: false, nextAction: "stop_and_report", verifyCouncilCap: { count: 3, cap: 3 } });
    expect(out.councilConcerns[0]).toContain("no verify council completed a verdict for this admission");
    expect(out.councilConcerns[0]).not.toContain("it changed since");
    expect(out.message).toContain("Stop and report");
    expect(out.message).not.toContain("Re-run plan review");
  });

  it("R5 Minor B — a torn PLAN-REVIEW-ROUNDS.json read does not erase the stored admission (no reset once it reads again)", async () => {
    const { verify, runDebate } = verifier();
    reviewRound("review-admit", "pass");
    await verify();
    await verify();
    const ledgerPath = planningArtifact(cwd, PLAN_REVIEW_ROUNDS);
    const ledger = readFileSync(ledgerPath, "utf8");
    writeFileSync(ledgerPath, "{ torn", "utf8");
    await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    writeFileSync(ledgerPath, ledger, "utf8");
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 3, last: { verdict: "revise" } });
    await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
  });

  it("R5 hardening — re-reviewing an UNCHANGED plan is not a new run: no +3 verify councils", async () => {
    const { verify, runDebate } = verifier();
    reviewRound("review-1", "pass");
    for (let i = 0; i < 3; i++) await verify();
    reviewRound("review-again-same-plan", "pass");
    expect(readVerifyCouncilState(cwd)).toMatchObject({ runs: 3, last: { verdict: "revise" } });
    const out = await verify();
    expect(runDebate).toHaveBeenCalledTimes(3);
    expect(out.verifyCouncilCap).toEqual({ count: 3, cap: 3 });
    // A re-review of a CHANGED plan is still a new run.
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Changed\n1. New work\n");
    reviewRound("review-changed", "pass");
    expect(readVerifyCouncilState(cwd).runs).toBe(0);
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
    expect(out).toMatchObject({ passed: false, nextAction: "retry", verifyCouncilState: { persisted: false } });
    // Not the cap: no "reached (0/3)" label, no cap object.
    expect(out.message).not.toContain("Verify-council cap reached");
    expect(out.verifyCouncilCap).toBeUndefined();
    expect(out.message).toContain("could not be persisted");
    expect(out.message).toContain("fail closed");
    expect(out.councilConcerns[0]).toContain("could not be persisted");
    expect(verifyMd()).toContain("verdict: fail");
  });

  it("an unpersisted counter under `stop` says stop_and_report", async () => {
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    mkdirSync(planningArtifact(cwd, "VERIFY-COUNCIL-STATE.json"), { recursive: true });
    const out = await verifier().verify();
    expect(out).toMatchObject({ passed: false, nextAction: "stop_and_report" });
  });

  it("writeVerifyCouncilState creates a missing planning directory", () => {
    const bare = mkdtempSync(join(tmpdir(), "verify-state-bare-"));
    try {
      expect(writeVerifyCouncilState(bare, { planDigest: null, runs: 1 })).toBe(true);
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
