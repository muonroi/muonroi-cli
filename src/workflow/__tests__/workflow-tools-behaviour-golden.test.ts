/**
 * Behaviour goldens for workflow-tools.ts paths the existing specs left uncovered
 * (scoped coverage run at bcec65aa; see docs/superpowers/plans/2026-12-20-tool-registry-split.md):
 * the plan-settlement toast (and its emit-failure log), the settled response an exhausted
 * review returns when the loop has stalled, and the orchestrator projection of flow_status.
 * They pin today's behaviour before the flow tools move into per-phase modules.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leader from "../../council/leader.js";
import { loadCatalog } from "../../models/registry.js";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import { registerFlowWorkflowTools } from "../workflow-tools.js";

const stubbornDebate = () =>
  vi.fn(
    async (_topic: string) =>
      "```council-verdict\n" +
      JSON.stringify({
        verdict: "revise",
        concerns: ["Secret gate cannot go red on the real corpus"],
        evidence: ["PLAN.md §7.5b"],
        findings: [
          {
            id: "F1",
            severity: "blocking",
            status: "open",
            claim: "Secret gate cannot go red on the real corpus",
            planReference: "PLAN.md §7.5b",
            evidenceKind: "plan-risk",
            evidence: ["PLAN.md §7.5b asserts zero Tier-2 hits"],
            reproduction: ["Run the gate on the corpus"],
            closure: "Add a seeded positive that must turn the gate red",
          },
        ],
      }) +
      "\n```",
  );

type Runtime = { emitEvent?: (e: unknown) => void };
const runtimeSlot = globalThis as { __muonroiAgentRuntime?: Runtime };

let cwd: string;
let bash: BashTool;
beforeAll(async () => {
  await loadCatalog();
});
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "flow-golden-"));
  mkdirSync(join(cwd, ".planning"), { recursive: true });
  bash = new BashTool(cwd);
  vi.stubEnv("MUONROI_FLOW_NATIVE", "1");
  vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_MAX_ATTEMPTS", "");
  vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "");
  vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "test-leader" });
});
afterEach(async () => {
  delete runtimeSlot.__muonroiAgentRuntime;
  await bash.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function flowTools(runDebate: ReturnType<typeof stubbornDebate>, budget: { used: number; max: number }) {
  return createBuiltinTools(bash, "agent", {
    modelId: "test-model",
    depthTier: "heavy",
    runDebate,
    planReviewBudget: { ...budget, stopRequested: false },
  });
}

describe("plan settlement announcement", () => {
  it("emits one warn toast naming the reason and the open items", async () => {
    const emitEvent = vi.fn();
    runtimeSlot.__muonroiAgentRuntime = { emitEvent };
    const tools = flowTools(stubbornDebate(), { used: 0, max: 3 });
    await tools.flow_plan!.execute!({ body: "# Plan\n1. step" }, {} as never);
    await tools.flow_plan_review!.execute!({}, {} as never);
    const second = JSON.parse((await tools.flow_plan_review!.execute!({}, {} as never)) as string);
    expect(second.settlement.reason).toBe("repeat_unchanged_plan");
    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith({
      t: "event",
      kind: "toast",
      level: "warn",
      text: "Plan review settled (repeat_unchanged_plan): proceeding with 1 open item(s) — F1",
    });
  });

  it("a throwing toast sink is logged and the settlement still returns", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runtimeSlot.__muonroiAgentRuntime = {
      emitEvent: () => {
        throw new Error("sink down");
      },
    };
    const tools = flowTools(stubbornDebate(), { used: 0, max: 3 });
    await tools.flow_plan!.execute!({ body: "# Plan\n1. step" }, {} as never);
    await tools.flow_plan_review!.execute!({}, {} as never);
    const second = JSON.parse((await tools.flow_plan_review!.execute!({}, {} as never)) as string);
    expect(second.planVerified).toBe(true);
    expect(error).toHaveBeenCalledWith("[flow] plan settlement toast emit failed: sink down");
  });
});

describe("exhausted review on a stalled loop", () => {
  it("settles with the full settled response instead of stopping", async () => {
    // Stop policy first: the stalled loop is refused and the allowance spent.
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
    const runDebate = stubbornDebate();
    const tools = flowTools(runDebate, { used: 0, max: 2 });
    await tools.flow_plan!.execute!({ body: "# Plan\n1. step" }, {} as never);
    await tools.flow_plan_review!.execute!({}, {} as never);
    const stopped = JSON.parse((await tools.flow_plan_review!.execute!({}, {} as never)) as string);
    expect(stopped.planVerified).toBe(false);
    // Proceed policy: the exhausted review now settles the same stalled loop.
    vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "");
    const settled = JSON.parse((await tools.flow_plan_review!.execute!({}, {} as never)) as string);
    expect(Object.keys(settled)).toEqual([
      "ok",
      "planVerified",
      "settlement",
      "review",
      "gates",
      "phase",
      "reviewBudget",
      "nextAction",
      "message",
    ]);
    expect(settled).toMatchObject({
      ok: true,
      planVerified: true,
      settlement: { reason: "repeat_unchanged_plan" },
      nextAction: "execute_with_open_items",
    });
    expect(runDebate).toHaveBeenCalledTimes(2);
  });
});

describe("flow_status projection", () => {
  const status = async (executionRole?: "orchestrator") => {
    const tools = registerFlowWorkflowTools({}, { cwd, sessionModelId: "m", depth: "standard", executionRole });
    return JSON.parse((await tools.flow_status!.execute!({}, {} as never)) as string) as Record<string, unknown>;
  };

  it("non-orchestrator: the raw status payload, no nextActions", async () => {
    const plain = await status();
    expect(plain.cwd).toBe(cwd);
    expect(plain).not.toHaveProperty("nextActions");
  });

  it("orchestrator: gate reasons cut at the first ' — ' and host-generated nextActions", async () => {
    const plain = await status();
    const projected = await status("orchestrator");
    const gates = plain.gates as Record<string, { reason?: string }>;
    const projectedGates = projected.gates as Record<string, { reason?: string }>;
    for (const name of ["canExecute", "canShip"]) {
      const reason = gates[name]?.reason;
      expect(projectedGates[name]?.reason).toBe(reason ? reason.split(" — ")[0] : undefined);
    }
    expect(projected.nextActions).toEqual([
      "Use exposed planning/review tools to resolve the reported gate; delegate substantive implementation and independent verification to eligible workers through task.",
      "If a required workflow transition is unavailable, report the exact blocked gate and obtain an authorized workflow path. Do not clear state, widen grants, invent a tool or bypass the guard.",
    ]);
  });
});

describe("flow_discuss", () => {
  it("reports the discuss phase, lands on plan via discuss:post, and appends trimmed notes to CONTEXT.md", async () => {
    const { readFileSync } = await import("node:fs");
    const { planningArtifact } = await import("../paths.js");
    const { readState } = await import("../workflow-engine.js");
    const tools = registerFlowWorkflowTools({}, { cwd, sessionModelId: "m", depth: "standard" });
    expect(
      JSON.parse((await tools.flow_discuss!.execute!({ notes: "  gray area A  " }, {} as never)) as string),
    ).toEqual({ phase: "discuss", ok: true });
    // The default discuss:post overlay advances the task to plan (loop-host.ts registerDefaultOverlays).
    expect(readState(cwd).phase).toBe("plan");
    await tools.flow_discuss!.execute!({ notes: "gray area B" }, {} as never);
    expect(readFileSync(planningArtifact(cwd, "CONTEXT.md"), "utf8")).toMatch(/gray area A\n[\s\S]*\ngray area B\n$/);
  });
});
