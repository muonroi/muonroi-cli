import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leader from "../../council/leader.js";
import { loadCatalog } from "../../models/registry.js";
import type { DeliverableReport } from "../../orchestrator/deliverable-gate.js";
import { filterExecutionTools } from "../../orchestrator/orchestration-policy.js";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import { planReviewBinding } from "../async-plan-review.js";
import { ensurePlanningWorkspace } from "../config-bridge.js";
import { planningArtifact } from "../paths.js";
import { VERDICT_OUTPUT_CONTRACT } from "../verdict-schema.js";
import { buildFlowStatusPayload, canExecute, canShip } from "../workflow-engine.js";

describe("flow workflow tools registry", () => {
  let tmp: string;
  const prev = process.env.MUONROI_FLOW_NATIVE;

  beforeAll(async () => {
    await loadCatalog();
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "flow-tools-"));
    // A temp directory inside the checkout must never anchor this fixture to the real plan.
    vi.stubEnv("MUONROI_FLOW_RUN_ANCHOR", "0");
    process.env.MUONROI_FLOW_NATIVE = "1";
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env.MUONROI_FLOW_NATIVE = prev;
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("registers flow_* tools when native flag on", () => {
    const bash = new BashTool(tmp);
    const tools = createBuiltinTools(bash, "agent", { modelId: "test-model", depthTier: "standard" });
    expect(tools.flow_status).toBeDefined();
    expect(tools.flow_plan).toBeDefined();
    expect(tools.flow_plan_review).toBeDefined();
    expect(tools.flow_execute).toBeDefined();
    expect(tools.flow_ship).toBeDefined();
  });

  it("binds a plan and its status to the live working directory without writing to the previous workspace", async () => {
    const target = join(tmp, "target");
    mkdirSync(target);
    const bash = new BashTool(tmp);
    const startPlanReview = vi.fn(async () => ({ success: true, output: "queued" }));
    const tools = createBuiltinTools(bash, "agent", {
      modelId: "test-model",
      depthTier: "standard",
      executionRole: "orchestrator",
      startPlanReview,
      readPlanReview: async () => {
        throw new Error("This test only starts a review");
      },
    });
    const options = { toolCallId: "scope-change", messages: [] };
    try {
      const refused = await tools.flow_plan!.execute!({ cwd: target, body: "# Target plan" }, options);
      expect(JSON.parse(String(refused))).toMatchObject({ ok: false, code: "flow_workspace_mismatch" });
      expect(existsSync(planningArtifact(tmp, "PLAN.md"))).toBe(false);
      bash.setCwd(target);
      const planned = await tools.flow_plan!.execute!({ cwd: target, body: "# Target plan" }, options);
      expect(JSON.parse(String(planned))).toMatchObject({ ok: true, path: planningArtifact(target, "PLAN.md") });
      expect(readFileSync(planningArtifact(target, "PLAN.md"), "utf8")).toBe("# Target plan");
      const status = await tools.flow_status!.execute!({}, options);
      expect(JSON.parse(String(status))).toMatchObject({ cwd: target });
      const review = await tools.flow_plan_review!.execute!({ cwd: tmp }, options);
      expect(JSON.parse(String(review))).toMatchObject({ ok: false, code: "flow_workspace_mismatch", cwd: target });
      expect(startPlanReview).not.toHaveBeenCalled();
      const started = await tools.flow_plan_review!.execute!({ cwd: target, action: "start" }, options);
      expect(JSON.parse(String(started))).toMatchObject({ ok: true, pending: true });
      expect(startPlanReview).toHaveBeenCalledWith(expect.objectContaining({ expectedCwd: target }), undefined);
      expect(existsSync(planningArtifact(tmp, "PLAN.md"))).toBe(false);
    } finally {
      await bash.cleanup();
    }
  });
  it.each([
    { degraded: [{ phase: "panel_select", reason: "insufficient_quota" }], admitted: false },
    { degraded: undefined, admitted: true },
  ])("completing a background review with degraded=$degraded admits=$admitted", async ({ degraded, admitted }) => {
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Edit src/a.ts\n2. Acceptance: bun test passes\n");
    const binding = planReviewBinding(tmp, { depth: "standard", revisionCycle: 0 });
    const leaderSpy = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-model" });
    const bash = new BashTool(tmp);
    try {
      const tools = createBuiltinTools(bash, "agent", {
        modelId: "test-model",
        depthTier: "standard",
        executionRole: "orchestrator",
        startPlanReview: vi.fn(async () => ({ success: true, output: "queued" })),
        readPlanReview: async () => ({
          synthesis: '```council-verdict\n{"verdict":"approve","concerns":[],"evidence":["PLAN.md"]}\n```',
          requiresAdjudication: true,
          binding,
          assertCurrent: () => {},
          ...(degraded ? { degraded } : {}),
        }),
      });
      const raw = await tools.flow_plan_review!.execute!(
        {
          action: "complete",
          jobId: "job-1",
          resultVersion: "v1",
          assessment: "Read the dossier; no open findings.",
          decisions: [],
        },
        { toolCallId: "complete-degraded", messages: [] },
      );
      const out = JSON.parse(String(raw));
      expect(out.planVerified).toBe(admitted);
      expect(canExecute(tmp, "standard").allowed).toBe(admitted);
      if (admitted) {
        expect(out.degraded).toBeUndefined();
      } else {
        expect(out.degraded).toMatchObject({ phases: ["panel_select"], rerunRequired: true });
        expect(out.review.degraded).toMatchObject({ phases: ["panel_select"] });
        expect(out.message).toContain("DEGRADED");
        expect(out.message).toContain("not plan admission");
      }
    } finally {
      leaderSpy.mockRestore();
      await bash.cleanup();
    }
  });
  it("F3 N3: a degraded revalidation completion with the allowance spent says stop, matching nextAction", async () => {
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Edit src/a.ts\n2. Acceptance: bun test passes\n");
    const binding = planReviewBinding(tmp, { depth: "standard", revisionCycle: 2 });
    const leaderSpy = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-model" });
    const bash = new BashTool(tmp);
    const budget = { used: 3, max: 3, stopRequested: true };
    try {
      const tools = createBuiltinTools(bash, "agent", {
        modelId: "test-model",
        depthTier: "standard",
        executionRole: "orchestrator",
        planReviewBudget: budget,
        startPlanReview: vi.fn(async () => ({ success: true, output: "queued" })),
        readPlanReview: async () => ({
          synthesis: '```council-verdict\n{"verdict":"approve","concerns":[],"evidence":["PLAN.md"]}\n```',
          requiresAdjudication: true,
          binding,
          assertCurrent: () => {},
          degraded: [{ phase: "plan_debate", reason: "quota", severity: "degraded" as const }],
          revalidation: {
            jobId: "verify-1",
            resultVersion: "vv1",
            sourceJobId: "council-1",
            sourceResultVersion: "cv1",
            inputsDigest: binding.inputsDigest,
          },
        }),
      });
      const out = JSON.parse(
        String(
          await tools.flow_plan_review!.execute!(
            { action: "complete", jobId: "verify-1", resultVersion: "vv1", assessment: "Checked.", decisions: [] },
            { toolCallId: "complete-reval", messages: [] },
          ),
        ),
      );
      expect(out.planVerified).toBe(false);
      expect(out.nextAction).toBe("stop_and_report");
      expect(out.message).toContain("allowance is spent");
      expect(out.message).not.toContain("start a fresh flow_plan_review");
      // A revalidation reserved nothing, so nothing is refunded.
      expect(budget.used).toBe(3);
    } finally {
      leaderSpy.mockRestore();
      await bash.cleanup();
    }
  });
  it("F3 N4: a leftover degraded PLAN-VERIFY is not mistaken for this call's degraded review", async () => {
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "   \n");
    writeFileSync(
      planningArtifact(tmp, "PLAN-VERIFY.md"),
      "# PLAN-VERIFY\nreviewId: old\n\nverdict: degraded\nrerunRequired: yes\ndegradedPhases: panel_select\n",
    );
    const leaderSpy = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-model" });
    const bash = new BashTool(tmp);
    const budget: { used: number; max: number; stopRequested: boolean; degradedReruns?: number } = {
      used: 0,
      max: 3,
      stopRequested: false,
    };
    const runDebate = vi.fn(async () => "unused");
    try {
      const tools = createBuiltinTools(bash, "agent", {
        modelId: "test-model",
        depthTier: "standard",
        runDebate,
        planReviewBudget: budget,
      });
      const out = JSON.parse(
        String(await tools.flow_plan_review!.execute!({}, { toolCallId: "empty-plan", messages: [] })),
      );
      expect(out.degraded).toBeUndefined();
      expect(budget.degradedReruns ?? 0).toBe(0);
      expect(budget.used).toBe(1);
      expect(runDebate).not.toHaveBeenCalled();
    } finally {
      leaderSpy.mockRestore();
      await bash.cleanup();
    }
  });
  it("F3: degraded verify councils are capped — no paid council past the cap, stop_and_report", async () => {
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_DEGRADED_RERUNS", "");
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Edit src/a.ts\n2. Acceptance: bun test passes\n");
    const leaderSpy = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-model" });
    const bash = new BashTool(tmp);
    const budget: { used: number; max: number; stopRequested: boolean; degradedVerifyRuns?: number } = {
      used: 0,
      max: 3,
      stopRequested: false,
    };
    const runDebate = vi.fn(async () => ({
      synthesis: '```council-verdict\n{"verdict":"approve","concerns":[]}\n```',
      degraded: [{ phase: "panel_select", reason: "quota", severity: "degraded" as const }],
    }));
    try {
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
      const first = await verify();
      expect(first.passed).toBe(false);
      expect(first.nextAction).toBeUndefined();
      const second = await verify();
      expect(second).toMatchObject({
        passed: false,
        nextAction: "stop_and_report",
        degradedVerifyRuns: { count: 2, cap: 2 },
      });
      const third = await verify();
      expect(third).toMatchObject({ passed: false, nextAction: "stop_and_report" });
      expect(third.councilConcerns[0]).toContain("no further verify council is bought");
      expect(runDebate).toHaveBeenCalledTimes(2);
    } finally {
      leaderSpy.mockRestore();
      await bash.cleanup();
    }
  });
  it("returns bounded machine-readable review concerns and a recovery action without unlocking or writing state", () => {
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(
      planningArtifact(tmp, "PLAN-REVIEW.md"),
      "# PLAN-REVIEW\nReview id: fixture-review\nRevision cycle: 1\n",
    );
    writeFileSync(
      planningArtifact(tmp, "PLAN-VERIFY.md"),
      "# PLAN-VERIFY\nverdict: revise\nverdictSource: structured\nverdictParseFailed: no\n\n## Concerns\n- Name the exact command and timeout.\n- Use at most three simultaneous workers.\n",
    );
    const before = readFileSync(planningArtifact(tmp, "STATE.md"), "utf8");
    const status = buildFlowStatusPayload(tmp, "standard");
    expect(status.gates.canExecute.allowed).toBe(false);
    expect(status.review).toMatchObject({
      verdict: "revise",
      reviewId: "fixture-review",
      recordedRevisionCycle: 1,
      nextAction: "revise_plan",
      revisionRequired: true,
      parseFailed: false,
      concerns: ["Name the exact command and timeout.", "Use at most three simultaneous workers."],
    });
    expect(readFileSync(planningArtifact(tmp, "STATE.md"), "utf8")).toBe(before);
  });
  it("reads status in a fresh workspace without creating planning state", async () => {
    const bash = new BashTool(tmp);
    try {
      const tools = createBuiltinTools(bash, "agent", {
        modelId: "test-model",
        depthTier: "heavy",
        executionRole: "orchestrator",
      });
      expect(
        JSON.parse((await tools.flow_status!.execute!({}, { toolCallId: "fresh-status", messages: [] })) as string)
          .gates,
      ).toBeDefined();
      const status = JSON.parse(
        (await tools.flow_status!.execute!({}, { toolCallId: "scope-status", messages: [] })) as string,
      );
      expect(status.gateScope.canExecute).toContain("flow_execute only");
      expect(status.gateScope.workerDispatch).toContain("own model, role, permission and concurrency");
      expect(status.gateScope.workerDispatch).toContain("Heavy-depth mutation admission");
      expect(status.gateScope.workerDispatch).toContain("worker_models, worker_capabilities");
      expect(existsSync(planningArtifact(tmp, "STATE.md"))).toBe(false);
    } finally {
      await bash.cleanup();
    }
  });
  it.each([
    "quick",
    "standard",
    "heavy",
  ] as const)("%s root planning descriptions name only tools in its actual inventory", async (depth) => {
    const bash = new BashTool(tmp);
    try {
      const native = createBuiltinTools(bash, "agent", {
        modelId: "test-model",
        depthTier: depth,
        executionRole: "orchestrator",
      });
      const tools = filterExecutionTools(native, native, "orchestrator");
      const inventory = Object.keys(tools);
      expect(inventory).toContain("flow_plan");
      expect(tools.flow_plan_review).toBeDefined(); // quick wakes can complete an owned heavy review
      for (const name of ["flow_plan", "flow_plan_review"]) {
        const advertised = tools[name]?.description?.match(/\bflow_[a-z_]+\b/g) ?? [];
        console.info(
          "root planning inventory",
          JSON.stringify({
            depth,
            tool: name,
            advertised,
            inventory: inventory.filter((tool) => tool.startsWith("flow_")),
          }),
        );
        for (const reference of advertised) expect(inventory).toContain(reference);
      }
      // The orchestrator records phase transitions and verification itself (session
      // 55c5b65b6938 could not close a run without flow_verify); workers never get them.
      for (const name of ["flow_execute", "flow_verify", "flow_ship"]) {
        expect(tools[name], name).toBeDefined();
        const advertised = tools[name]?.description?.match(/\bflow_[a-z_]+\b/g) ?? [];
        for (const reference of advertised) expect(inventory).toContain(reference);
      }
      expect(existsSync(planningArtifact(tmp, "STATE.md"))).toBe(false);
    } finally {
      await bash.cleanup();
    }
  });
  it("root FLOW status projects action advice while preserving state, artifacts and refusal guards", async () => {
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN-VERIFY.md"), "verdict: revise\n", "utf8");
    const statePath = planningArtifact(tmp, "STATE.md");
    const stateBefore = readFileSync(statePath, "utf8");
    const original = buildFlowStatusPayload(tmp, "standard");
    const executeGate = canExecute(tmp, "standard");
    const shipGate = canShip(tmp, "standard");
    const tools = createBuiltinTools(new BashTool(tmp), "agent", {
      modelId: "test-model",
      depthTier: "standard",
      executionRole: "orchestrator",
    });
    expect(tools.flow_plan!.description).not.toContain("flow_execute");
    expect(tools.flow_plan_review!.description).not.toContain("flow_execute");
    const status = JSON.parse(
      (await tools.flow_status!.execute!({}, { toolCallId: "root-status", messages: [] })) as string,
    );
    expect(status.state).toEqual(original.state);
    expect(status.artifacts).toEqual(original.artifacts);
    expect(status.gates.canExecute.allowed).toBe(executeGate.allowed);
    expect(status.gates.canShip.allowed).toBe(shipGate.allowed);
    expect(JSON.stringify(status.gates)).not.toMatch(/flow_execute|flow_verify|flow_ship/);
    expect(status.nextActions.join(" ")).toContain("delegate");
    expect(status.nextActions.join(" ")).toContain("Do not clear state");
    expect(canExecute(tmp, "standard")).toEqual(executeGate);
    expect(canShip(tmp, "standard")).toEqual(shipGate);
    expect(readFileSync(statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(planningArtifact(tmp, "PLAN-VERIFY.md"), "utf8")).toBe("verdict: revise\n");
    for (const executionRole of ["worker", "infrastructure", undefined] as const) {
      const other = createBuiltinTools(new BashTool(tmp), "agent", {
        modelId: "test-model",
        depthTier: "standard",
        executionRole,
      });
      const payload = JSON.parse(
        (await other.flow_status!.execute!({}, { toolCallId: "other-status", messages: [] })) as string,
      );
      expect(payload.gates).toEqual(original.gates);
      expect(payload.nextActions).toBeUndefined();
    }
  });

  it("flow_execute blocked before plan-verify at standard depth", async () => {
    const bash = new BashTool(tmp);
    const tools = createBuiltinTools(bash, "agent", { modelId: "test-model", depthTier: "standard" });
    const exec = tools.flow_execute as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    const out = await exec.execute({});
    const parsed = JSON.parse(out) as { blocked?: boolean; reason?: string };
    expect(parsed.blocked).toBe(true);
    expect(parsed.reason).toContain("plan-verify");
  });

  it.each(["flow_plan_review", "flow_verify"])("threads the owning SDK cancellation through %s", async (name) => {
    const leader = await import("../../council/leader.js");
    const resolution = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-leader" });
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Implement change\n2. Verify tests\n", "utf8");
    const controller = new AbortController();
    let childSignal: AbortSignal | undefined;
    const debate = vi.fn(async (_topic: string, signal?: AbortSignal, _contract?: string) => {
      childSignal = signal;
      controller.abort(new DOMException("Owning tool cancelled", "AbortError"));
      return '```council-verdict\n{"verdict":"approve","concerns":[]}\n```';
    });
    const tools = createBuiltinTools(new BashTool(tmp), "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: debate,
    });
    const execute = tools[name].execute as (...args: any[]) => Promise<unknown>;
    try {
      await expect(
        execute(
          { passed: true, evidence: "tests passed" },
          { toolCallId: "cancel-review", messages: [], abortSignal: controller.signal },
        ),
      ).rejects.toThrow("Owning tool cancelled");
      expect(childSignal).toBe(controller.signal);
      expect(debate).toHaveBeenCalledTimes(1);
      expect(debate.mock.calls[0]?.[2]).toBe(VERDICT_OUTPUT_CONTRACT);
      expect(existsSync(planningArtifact(tmp, name === "flow_verify" ? "VERIFY-COUNCIL.md" : "PLAN-VERIFY.md"))).toBe(
        false,
      );
    } finally {
      resolution.mockRestore();
    }
  });

  // Session 36185ebf61a8: F4 re-raised in verify rounds 1, 3 and 4 although worker
  // steady-teal-otter had produced that proof; main's evidence (capped at 4k) left it out.
  it("flow_verify hands the host-recorded worker evidence to the verify council", async () => {
    const leader = await import("../../council/leader.js");
    const resolution = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-leader" });
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Implement change\n2. Verify tests\n", "utf8");
    const topics: string[] = [];
    const debate = vi.fn(async (topic: string) => {
      topics.push(topic);
      return '```council-verdict\n{"verdict":"approve","concerns":[]}\n```';
    });
    const hostBlock =
      "- steady-teal-otter [general, complete] E2E dual-home byte-compare proof\n  answer: both homes unchanged";
    const tools = createBuiltinTools(new BashTool(tmp), "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: debate,
      verifyWorkerEvidence: async () => hostBlock,
    });
    try {
      const execute = tools.flow_verify!.execute as (...args: any[]) => Promise<string>;
      const out = JSON.parse(
        await execute({ passed: true, evidence: "tests passed" }, { toolCallId: "verify-host", messages: [] }),
      );
      expect(out.passed).toBe(true);
      expect(topics).toHaveLength(1);
      expect(topics[0]).toContain("### Host-recorded worker evidence");
      expect(topics[0]).toContain("both homes unchanged");
    } finally {
      resolution.mockRestore();
    }
  });

  // Run 0a0d0430e149: "Commit message ..." in the prompt, 0 commits, untracked + gitignored deliverables,
  // and still a final answer. The host measures the deliverable; evidence text cannot satisfy it.
  it("flow_verify refuses to record a pass while the host deliverable check has unmet requirements", async () => {
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Convert\n", "utf8");
    const debate = vi.fn(async () => '```council-verdict\n{"verdict":"approve","concerns":[]}\n```');
    const refusal = "the goal asks for a commit but there are 0 commits since base commit a413be7e: out/a.md";
    const tools = createBuiltinTools(new BashTool(tmp), "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: debate,
      deliverableReport: async () =>
        ({ refusals: [refusal], evidence: "### Host-measured deliverable facts" }) as unknown as DeliverableReport,
    });
    const execute = tools.flow_verify!.execute as (...args: any[]) => Promise<string>;
    const out = JSON.parse(
      await execute({ passed: true, evidence: "tests passed" }, { toolCallId: "verify-deliv", messages: [] }),
    );
    expect(out.passed).toBe(false);
    expect(out.deliverableRefusals).toEqual([refusal]);
    expect(out.message).toContain("0 commits");
    expect(debate).not.toHaveBeenCalled();
    const verify = readFileSync(planningArtifact(tmp, "VERIFY.md"), "utf8");
    expect(verify).toMatch(/^verdict: fail$/m);
    expect(verify).toContain("out/a.md");
  });

  it("flow_verify hands the deliverable facts to the council ahead of the worker evidence when nothing is unmet", async () => {
    const leader = await import("../../council/leader.js");
    const resolution = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-leader" });
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Convert\n", "utf8");
    const topics: string[] = [];
    const debate = vi.fn(async (topic: string) => {
      topics.push(topic);
      return '```council-verdict\n{"verdict":"approve","concerns":[]}\n```';
    });
    const tools = createBuiltinTools(new BashTool(tmp), "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: debate,
      verifyWorkerEvidence: async () => "- worker-one done",
      deliverableReport: async () =>
        ({
          refusals: [],
          evidence: "### Host-measured deliverable facts\n- commits since base: 2",
        }) as unknown as DeliverableReport,
    });
    try {
      const execute = tools.flow_verify!.execute as (...args: any[]) => Promise<string>;
      const out = JSON.parse(
        await execute({ passed: true, evidence: "tests passed" }, { toolCallId: "verify-deliv-ok", messages: [] }),
      );
      expect(out.passed).toBe(true);
      expect(topics[0]).toContain("- commits since base: 2");
      expect(topics[0]!.indexOf("Host-measured deliverable facts")).toBeLessThan(topics[0]!.indexOf("worker-one done"));
    } finally {
      resolution.mockRestore();
    }
  });

  it("flow_verify still runs the council when the host evidence hook throws", async () => {
    const leader = await import("../../council/leader.js");
    const resolution = vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-leader" });
    ensurePlanningWorkspace(tmp, "test-model");
    writeFileSync(planningArtifact(tmp, "PLAN.md"), "# Plan\n1. Implement change\n", "utf8");
    const debate = vi.fn(async () => '```council-verdict\n{"verdict":"approve","concerns":[]}\n```');
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const tools = createBuiltinTools(new BashTool(tmp), "agent", {
      modelId: "test-model",
      depthTier: "standard",
      runDebate: debate,
      verifyWorkerEvidence: async () => {
        throw new Error("ledger unreadable");
      },
    });
    try {
      const execute = tools.flow_verify!.execute as (...args: any[]) => Promise<string>;
      const out = JSON.parse(
        await execute({ passed: true, evidence: "tests passed" }, { toolCallId: "verify-host-err", messages: [] }),
      );
      expect(out.passed).toBe(true);
      expect(debate).toHaveBeenCalledTimes(1);
      expect(
        error.mock.calls.some((c) => String(c[0]).includes("host worker evidence unavailable: ledger unreadable")),
      ).toBe(true);
    } finally {
      error.mockRestore();
      resolution.mockRestore();
    }
  });

  it("flow_execute allowed after plan-review council pass", async () => {
    const bash = new BashTool(tmp);
    ensurePlanningWorkspace(tmp, "deepseek-v4-flash");
    const planBody = "# Plan\n\n1. Edit src/foo.ts\n2. Step two\n3. Acceptance: tests pass\n";
    writeFileSync(planningArtifact(tmp, "PLAN.md"), planBody, "utf8");

    const tools = createBuiltinTools(bash, "agent", {
      modelId: "deepseek-v4-flash",
      depthTier: "standard",
    });
    const review = tools.flow_plan_review as unknown as { execute: () => Promise<string> };
    await review.execute();

    const exec = tools.flow_execute as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    const out = await exec.execute({});
    const parsed = JSON.parse(out) as { blocked?: boolean };
    expect(parsed.blocked).toBe(false);
  });

  it("flow_verify rejects pass without evidence", async () => {
    const bash = new BashTool(tmp);
    const tools = createBuiltinTools(bash, "agent", { modelId: "test-model", depthTier: "standard" });
    const verify = tools.flow_verify as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    const out = await verify.execute({ passed: true });
    const parsed = JSON.parse(out) as { ok?: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("evidence");
  });

  it("flow_verify runs verify-council when passed=true at heavy depth and honors its verdict", async () => {
    const bash = new BashTool(tmp);
    ensurePlanningWorkspace(tmp, "deepseek-v4-flash");
    const planBody = "# Plan\n\n## Acceptance\n- returns a token\n";
    writeFileSync(planningArtifact(tmp, "PLAN.md"), planBody, "utf8");

    const runDebate = async () =>
      '```council-verdict\n{"verdict":"revise","concerns":["missing null-token guard"],"evidence":[],"rationale":"gap"}\n```';

    const tools = createBuiltinTools(bash, "agent", {
      modelId: "deepseek-v4-flash",
      depthTier: "heavy",
      runDebate,
    });
    const verify = tools.flow_verify as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    const out = await verify.execute({ passed: true, evidence: "42 tests passed" });
    const parsed = JSON.parse(out) as { ok?: boolean; phase?: string; passed?: boolean; councilConcerns?: string[] };
    expect(parsed.phase).toBe("debug");
    expect(parsed.passed).toBe(false);
    expect(parsed.councilConcerns?.join(" ")).toContain("null-token");
    expect(existsSync(planningArtifact(tmp, "VERIFY-COUNCIL.md"))).toBe(true);
  });

  it("flow_verify skips council on passed=false (deterministic fail → debug, no council)", async () => {
    const bash = new BashTool(tmp);
    ensurePlanningWorkspace(tmp, "deepseek-v4-flash");
    const tools = createBuiltinTools(bash, "agent", { modelId: "deepseek-v4-flash", depthTier: "heavy" });
    const verify = tools.flow_verify as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    const out = await verify.execute({ passed: false });
    const parsed = JSON.parse(out) as { phase?: string };
    expect(parsed.phase).toBe("debug");
    expect(existsSync(planningArtifact(tmp, "VERIFY-COUNCIL.md"))).toBe(false);
  });

  it("flow_ship writes SHIP.md after verify pass", async () => {
    const bash = new BashTool(tmp);
    ensurePlanningWorkspace(tmp, "deepseek-v4-flash");
    const planBody = "# Plan\n\n1. Edit src/foo.ts\n2. Step two\n3. Acceptance: tests pass\n";
    writeFileSync(planningArtifact(tmp, "PLAN.md"), planBody, "utf8");

    const tools = createBuiltinTools(bash, "agent", {
      modelId: "deepseek-v4-flash",
      depthTier: "quick",
    });
    const verify = tools.flow_verify as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    await verify.execute({ passed: true, evidence: "bun test — all green" });

    const ship = tools.flow_ship as unknown as {
      execute: (input: Record<string, unknown>) => Promise<string>;
    };
    const out = await ship.execute({ notes: ["ready"] });
    const parsed = JSON.parse(out) as { ok?: boolean; blocked?: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.blocked).not.toBe(true);
    expect(existsSync(planningArtifact(tmp, "SHIP.md"))).toBe(true);
  });
});
