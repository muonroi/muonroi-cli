/**
 * One job: the per-workspace state every FLOW tool builder shares
 * (`FlowToolContext`: options, cwd, depth, session model/id, runTask, the plan
 * review budget, the review policy), plus the JSON reply helper and the
 * workspace-mismatch refusal.
 */

import { relative, resolve } from "node:path";
import { runAnchoredStateRoot } from "../flow/run-root.js";
import { canonicalize } from "../tools/write-scope.js";
import { createPlanReviewBudget, type PlanReviewBudget } from "./review-budget.js";
import type { FlowWorkflowToolOpts } from "./workflow-tools.js";
import type { FlowReviewPolicy } from "./workflow-tools-review-policy.js";

export interface FlowToolContext {
  opts: FlowWorkflowToolOpts;
  cwd: string;
  depth: string;
  sessionModelId: string;
  sessionId?: string;
  runTask?: FlowWorkflowToolOpts["runTask"];
  reviewBudget: PlanReviewBudget;
  policy: FlowReviewPolicy;
}

/** The context without its review policy (the policy is built from it). */
export type FlowToolBase = Omit<FlowToolContext, "policy">;

export function createFlowToolContext(opts: FlowWorkflowToolOpts): FlowToolBase {
  const depth = opts.depth ?? "standard";
  const { cwd, sessionModelId, sessionId, runTask } = opts;
  const reviewBudget = opts.planReviewBudget ?? createPlanReviewBudget(cwd);
  return { opts, cwd, depth, sessionModelId, sessionId, runTask, reviewBudget };
}

export function json(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

export function flowWorkspaceMismatch(cwd: string, requested: unknown): string | undefined {
  if (typeof requested !== "string" || !requested.trim()) return undefined;
  const expected = canonicalize(runAnchoredStateRoot(resolve(cwd, requested)));
  const active = canonicalize(runAnchoredStateRoot(cwd));
  if (relative(active, expected) === "") return undefined;
  return json({
    ok: false,
    code: "flow_workspace_mismatch",
    cwd,
    expectedCwd: expected,
    message: "Change the session working directory to the intended workspace before writing or reviewing its plan.",
  });
}
