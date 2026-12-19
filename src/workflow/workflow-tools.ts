import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dynamicTool, jsonSchema, type ToolSet } from "ai";
import type { DeliverableReport as DeliverableGateReport } from "../orchestrator/deliverable-gate.js";
import type { ExecutionRole } from "../orchestrator/orchestration-policy.js";
import type { TaskRequest, ToolResult } from "../types/index.js";
import type { AsyncPlanReviewHost } from "./async-plan-review.js";
import { ensurePlanningWorkspace } from "./config-bridge.js";
import { isFlowNativeEnabled } from "./flags.js";
import { getFlowLoopHost, loopHostContext } from "./loop-host.js";
import { planningArtifact, planningRoot } from "./paths.js";
import type { PlanDebateResult } from "./plan-council.js";
import { type PlanReviewBudget, planReviewBudgetStatus } from "./review-budget.js";
import { advancePhase, buildFlowStatusPayload, canExecute, canShip, setStateField } from "./workflow-engine.js";
import { createFlowToolContext, type FlowToolContext, flowWorkspaceMismatch, json } from "./workflow-tools-context.js";
import { flowStateExcludePathspecs, readImplementationDiff } from "./workflow-tools-diff.js";
import { buildFlowPlanReviewTool } from "./workflow-tools-plan-review.js";
import { createFlowReviewPolicy } from "./workflow-tools-review-policy.js";
import { buildFlowVerifyTool } from "./workflow-tools-verify.js";

export { flowStateExcludePathspecs, readImplementationDiff };

export interface FlowWorkflowToolOpts extends AsyncPlanReviewHost {
  executionRole?: ExecutionRole;
  cwd: string;
  getCwd?: () => string;
  sessionModelId: string;
  sessionId?: string;
  depth?: string;
  planReviewBudget?: PlanReviewBudget;
  runTask?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
  /** A `PlanDebateResult` carries the council record's degraded steps (F3); a string means "not degraded". */
  runDebate?: (
    topic: string,
    abortSignal?: AbortSignal,
    synthesisOutputContract?: string,
  ) => Promise<string | PlanDebateResult>;
  /** Host-recorded evidence of this session's finished workers, handed to the verify council. */
  verifyWorkerEvidence?: () => Promise<string>;
  /** Host-measured deliverable facts and refusals (commits, tracked files, fidelity probe) for the completion/verify gate. */
  deliverableReport?: () => Promise<DeliverableGateReport | null>;
}

export function registerFlowWorkflowTools(tools: ToolSet, opts: FlowWorkflowToolOpts): ToolSet {
  if (!isFlowNativeEnabled()) return tools;
  const initial = registerWorkspaceFlowTools({}, opts);
  if (!opts.getCwd) return Object.assign(tools, initial);

  const getCwd = opts.getCwd;
  const scoped = new Map([[opts.cwd, initial]]);
  for (const [name, tool] of Object.entries(initial)) {
    tools[name] = {
      ...tool,
      execute: async (input, context) => {
        const cwd = getCwd();
        let current = scoped.get(cwd);
        if (!current) {
          current = registerWorkspaceFlowTools({}, { ...opts, cwd });
          scoped.set(cwd, current);
        }
        return current[name]!.execute!(input, context);
      },
    };
  }
  return tools;
}

function registerWorkspaceFlowTools(tools: ToolSet, opts: FlowWorkflowToolOpts): ToolSet {
  const base = createFlowToolContext(opts);
  const ctx: FlowToolContext = { ...base, policy: createFlowReviewPolicy(base) };
  const { cwd, depth, sessionModelId, sessionId, reviewBudget } = ctx;
  const { exhaustedReview } = ctx.policy;

  tools.flow_status = dynamicTool({
    description:
      "Read machine-readable native Muonroi Flow JSON: phase, gates, review concerns/artifact/nextAction, progress and completion scope. Pure read.",
    inputSchema: jsonSchema({ type: "object", properties: {}, additionalProperties: false }),
    execute: async () => {
      // Status is read-only even in a fresh workspace. Turn preparation/planning
      // owns bootstrap; inspecting a workflow must never create or unlock it.
      const status = {
        ...buildFlowStatusPayload(cwd, depth),
        cwd,
        planningRoot: planningRoot(cwd),
        reviewBudget: planReviewBudgetStatus(reviewBudget),
        gateScope: {
          canExecute:
            "Admission for flow_execute only; not a global task/delegate execution lock. Separately, an enabled heavy-depth mutation gate checks task dispatch that exposes mutation tools. Discovery and read-only research remain available.",
          canShip: "Admission for flow_ship only.",
          workerDispatch:
            "task/delegate apply their own model, role, permission and concurrency checks. Heavy-depth mutation admission also applies to mutation-capable task dispatch, independently of safe/auto/yolo permissions. worker_models, worker_capabilities and read-only research do not require a reviewed plan.",
        },
      };
      if (opts.executionRole !== "orchestrator") return json(status);
      // Preserve gate facts and durable state; project only host-generated action advice.
      const gate = (value: typeof status.gates.canExecute) => ({
        ...value,
        ...(value.reason ? { reason: value.reason.split(" — ")[0] } : {}),
      });
      return json({
        ...status,
        gates: { ...status.gates, canExecute: gate(status.gates.canExecute), canShip: gate(status.gates.canShip) },
        nextActions: status.reviewBudget.exhausted
          ? [
              "No additional ordinary plan rewrite or council is authorized. Read-only verification and completion of an unchanged bound review remain available. Changed plan: use flow_plan_review(action=revalidate, original jobId/resultVersion, reason, optional planBody) for fresh independent verification of the corrected planning/source snapshot; read its dossier, then complete its exact result with main decisions. No allowance reset or stale-verdict reuse. Fix evidenced gaps, then revalidate changed inputs with the original council; unchanged failed work is not retried.",
            ]
          : [
              "Use exposed planning/review tools to resolve the reported gate; delegate substantive implementation and independent verification to eligible workers through task.",
              "If a required workflow transition is unavailable, report the exact blocked gate and obtain an authorized workflow path. Do not clear state, widen grants, invent a tool or bypass the guard.",
            ],
      });
    },
  });

  tools.flow_discuss = dynamicTool({
    description: "Enter FLOW discuss phase — surface ambiguities before planning. Sets STATE.md phase to discuss.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        notes: { type: "string", description: "Gray-area notes to append" },
      },
    }),
    execute: async (input: any) => {
      ensurePlanningWorkspace(cwd, sessionModelId);
      const host = getFlowLoopHost();
      host.ensureHost(cwd, sessionModelId);
      advancePhase(cwd, "discuss");
      await host.onDiscussComplete(loopHostContext(cwd, sessionModelId, depth, { phase: "discuss" }));
      if (input.notes?.trim()) {
        const ctxPath = planningArtifact(cwd, "CONTEXT.md");
        const prior = existsSync(ctxPath) ? readFileSync(ctxPath, "utf8") : "# CONTEXT\n\n";
        writeFileSync(ctxPath, `${prior}\n${input.notes.trim()}\n`, "utf8");
      }
      return json({ phase: "discuss", ok: true });
    },
  });

  const flowPlan = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Write PLAN.md in the session's current workspace. Supply cwd to confirm the intended workspace, especially when changing repositories. Resolve required review before dispatch."
        : "Write PLAN.md in the session's current workspace. Supply cwd to confirm the intended workspace. Call before flow_plan_review and flow_execute.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        body: { type: "string", description: "Full PLAN.md markdown body" },
        cwd: { type: "string", description: "Expected active workspace. Change the session cwd first if it differs." },
      },
      required: ["body"],
    }),
    execute: async (input: any) => {
      const mismatch = flowWorkspaceMismatch(cwd, input?.cwd);
      if (mismatch) return mismatch;
      if (reviewBudget.used >= reviewBudget.max) return exhaustedReview();
      if (!input.body?.trim()) {
        return json({ ok: false, error: "flow_plan requires non-empty body" });
      }
      ensurePlanningWorkspace(cwd, sessionModelId);
      writeFileSync(planningArtifact(cwd, "PLAN.md"), input.body.trim(), "utf8");
      setStateField(cwd, "Plan Verified", "no");
      advancePhase(cwd, "plan");
      const host = getFlowLoopHost();
      const ctx = loopHostContext(cwd, sessionModelId, depth, {
        phase: "plan",
        sessionId,
        planBody: input.body.trim(),
        planTitle: input.body
          .trim()
          .match(/^#\s+(.+)$/m)?.[1]
          ?.trim(),
      });
      await host.onPlanWritten(ctx);
      return json({ ok: true, path: planningArtifact(cwd, "PLAN.md") });
    },
  });
  tools.flow_plan = { ...flowPlan, strict: false };

  // A resumed owner must still be able to complete its durable heavy review
  // when the new short wake-up message is classified as quick.
  if (depth !== "quick" || opts.executionRole === "orchestrator") {
    tools.flow_plan_review = buildFlowPlanReviewTool(ctx);
  }

  tools.flow_execute = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Record the move to the execute phase after plan-verify pass (or settlement). Dispatch implementation to workers via task/delegate."
        : "Advance to execute phase after plan-verify pass. Does not run code itself — unlocks implement step in workflow state.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        force: { type: "boolean", description: "Bypass plan-verify gate (yolo/debug only)" },
      },
    }),
    execute: async (input: any) => {
      const gate = canExecute(cwd, depth);
      if (!gate.allowed && !input.force) {
        return json({ blocked: true, reason: gate.reason });
      }
      const host = getFlowLoopHost();
      const ctx = loopHostContext(cwd, sessionModelId, depth);
      await host.onExecuteStart(ctx);
      advancePhase(cwd, "execute");
      return json({ blocked: false, phase: "execute" });
    },
  });

  tools.flow_verify = buildFlowVerifyTool(ctx);

  tools.flow_ship = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Record delivery after a recorded flow_verify pass — writes .planning/SHIP.md (notes and suggested commit message only)."
        : "Polish delivery after flow_verify pass — writes .planning/SHIP.md. Call when task is ready to hand off.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        notes: {
          type: "array",
          items: { type: "string" },
          description: "Optional delivery notes (agent-supplied, unverified)",
        },
        commitMessage: {
          type: "string",
          description: "Suggested commit message (stored in SHIP.md only, no git)",
        },
      },
      additionalProperties: false,
    }),
    execute: async (input: any) => {
      const gate = canShip(cwd, depth);
      if (!gate.allowed) {
        return json({ blocked: true, reason: gate.reason });
      }
      const host = getFlowLoopHost();
      const ctx = loopHostContext(cwd, sessionModelId, depth, {
        sessionId,
        shipNotes: input.notes,
        commitMessage: input.commitMessage,
      });
      const shipResult = await host.onShipComplete(ctx);
      advancePhase(cwd, "review");
      return json({
        ok: true,
        phase: "review",
        shipMdPath: planningArtifact(cwd, "SHIP.md"),
        loop: shipResult,
      });
    },
  });

  return tools;
}
