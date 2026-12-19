/**
 * One job: the FLOW tool surface — its options type, the per-cwd scoping wrapper
 * (registerFlowWorkflowTools builds one tool set per session cwd, lazily) and the
 * ordered assembler (the order is part of the prompt-cache prefix;
 * src/tools/__tests__/registry-manifest-golden.test.ts pins it). Each tool lives
 * in a workflow-tools-*.ts module.
 */

import type { ToolSet } from "ai";
import type { DeliverableReport as DeliverableGateReport } from "../orchestrator/deliverable-gate.js";
import type { ExecutionRole } from "../orchestrator/orchestration-policy.js";
import type { TaskRequest, ToolResult } from "../types/index.js";
import type { AsyncPlanReviewHost } from "./async-plan-review.js";
import { isFlowNativeEnabled } from "./flags.js";
import type { PlanDebateResult } from "./plan-council.js";
import type { PlanReviewBudget } from "./review-budget.js";
import { createFlowToolContext, type FlowToolContext } from "./workflow-tools-context.js";
import { flowStateExcludePathspecs, readImplementationDiff } from "./workflow-tools-diff.js";
import {
  buildFlowDiscussTool,
  buildFlowExecuteTool,
  buildFlowPlanTool,
  buildFlowShipTool,
  buildFlowStatusTool,
} from "./workflow-tools-phases.js";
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
  tools.flow_status = buildFlowStatusTool(ctx);
  tools.flow_discuss = buildFlowDiscussTool(ctx);
  tools.flow_plan = buildFlowPlanTool(ctx);

  // A resumed owner must still be able to complete its durable heavy review
  // when the new short wake-up message is classified as quick.
  if (ctx.depth !== "quick" || opts.executionRole === "orchestrator") {
    tools.flow_plan_review = buildFlowPlanReviewTool(ctx);
  }

  tools.flow_execute = buildFlowExecuteTool(ctx);
  tools.flow_verify = buildFlowVerifyTool(ctx);
  tools.flow_ship = buildFlowShipTool(ctx);

  return tools;
}
