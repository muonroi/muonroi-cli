/**
 * One job: the flow_plan_review tool — start / revalidate / complete a plan
 * council (background for the orchestrator, inline otherwise), spend the review
 * allowance, and apply the review policy's settlement and caps.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import type { CompletedPlanReview } from "./async-plan-review.js";
import { getFlowLoopHost, loopHostContext, taskToRunPerspectiveFn } from "./loop-host.js";
import { planReviewBudgetStatus } from "./review-budget.js";
import { MainReviewAssessmentSchema } from "./review-findings.js";
import { buildFlowStatusPayload, readState } from "./workflow-engine.js";
import type { FlowWorkflowToolOpts } from "./workflow-tools.js";
import { type FlowToolContext, flowWorkspaceMismatch, json } from "./workflow-tools-context.js";

export function buildFlowPlanReviewTool(ctx: FlowToolContext): Tool {
  const { opts, cwd, depth, sessionModelId, sessionId, runTask, reviewBudget } = ctx;
  const {
    convergenceOutcome,
    settledResponse,
    degradedRerunCap,
    degradedCapReached,
    degradedCapResponse,
    exhaustedReview,
  } = ctx.policy;
  const flowPlanReview = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Start a background plan council; returns immediately. Read result and dossier via delegation_read, verify claims, then complete with jobId/resultVersion, assessment and per-finding decisions. Changed plan: action=revalidate (original jobId/resultVersion, reason, optional planBody) runs one independent verify worker; complete it the same way."
        : "Run multi-perspective plan council (research + skeptic at standard; full council at heavy). Mandatory before flow_execute at standard/heavy depth.",
    inputSchema: planReviewInputSchema(opts),
    execute: async (input: any, context) => {
      const mismatch = flowWorkspaceMismatch(cwd, input?.cwd);
      if (mismatch) return mismatch;
      const abortSignal = context?.abortSignal;
      abortSignal?.throwIfAborted();
      let completed: CompletedPlanReview | undefined;
      if (opts.executionRole === "orchestrator") {
        if (input.modelId !== undefined && input.action !== "revalidate")
          return json({
            ok: false,
            code: "plan_revalidation_refused",
            message: "modelId requires action=revalidate.",
          });
        if (!opts.startPlanReview || !opts.readPlanReview)
          return json({
            ok: false,
            code: "background_review_unavailable",
            message:
              "Native background review callbacks are unavailable. No inline council or gate override was attempted.",
          });
        if (input.action === "revalidate") {
          if (!input.jobId || !input.resultVersion || !input.reason?.trim())
            return json({
              ok: false,
              code: "plan_revalidation_refused",
              message: "Revalidation requires the exact owned source council and a concrete reason.",
            });
          try {
            const receipt = await opts.startPlanReview(
              {
                depth,
                revisionCycle: reviewBudget.used,
                expectedCwd: cwd,
                revalidation: {
                  jobId: input.jobId,
                  resultVersion: input.resultVersion,
                  reason: input.reason,
                  planBody: input.planBody,
                  modelId: input.modelId,
                },
              },
              abortSignal,
            );
            if (receipt.success) reviewBudget.stopRequested = true;
            return json({
              ok: receipt.success,
              pending: receipt.success,
              receipt,
              reviewBudget: planReviewBudgetStatus(reviewBudget),
              nextAction: receipt.success ? "await_background_result" : "report_dispatch_failure",
              message:
                "One independent current-plan verification, not another council. No gate verdict or allowance reset. Read its result and dossier, then complete with main's per-finding decisions.",
            });
          } catch (err) {
            console.error(`[flow] plan revalidation refused: ${(err as Error).message}`);
            return json({ ok: false, code: "plan_revalidation_refused", message: (err as Error).message });
          }
        }
        if (input.action === "complete") {
          // Name every gap in ONE refusal; a one-gap-per-call refusal costs the caller a round trip each.
          const missing = [
            !input.jobId && "jobId",
            !input.resultVersion && "resultVersion",
            !input.assessment?.trim() && "assessment (main's non-empty evidence assessment)",
          ].filter(Boolean) as string[];
          if (missing.length > 0) {
            const problems = [`missing: ${missing.join(", ")}`];
            if (input.jobId && input.resultVersion) {
              // Also surface the review-binding problem (unread/mismatched result) so it is not hidden behind the missing fields.
              try {
                await opts.readPlanReview({
                  jobId: input.jobId,
                  resultVersion: input.resultVersion,
                  expectedCwd: cwd,
                });
              } catch (err) {
                console.error(`[flow] plan review completion pre-check failed: ${(err as Error).message}`);
                problems.push((err as Error).message.replace(/^plan_review_refused:\s*/, ""));
              }
            }
            return json({
              ok: false,
              code: "plan_review_refused",
              message: `Completion requires jobId, resultVersion and main's non-empty evidence assessment. ${problems.join("; ")}`,
            });
          }
          try {
            completed = await opts.readPlanReview({
              jobId: input.jobId,
              resultVersion: input.resultVersion,
              expectedCwd: cwd,
            });
            await completed.assertCurrent();
            if (completed.requiresAdjudication)
              MainReviewAssessmentSchema.parse({
                assessment: input.assessment,
                decisions: input.decisions,
                jobId: input.jobId,
                resultVersion: input.resultVersion,
              });
          } catch (err) {
            console.error(`[flow] plan review completion refused: ${(err as Error).message}`);
            return json({ ok: false, code: "plan_review_refused", message: (err as Error).message });
          }
        } else if (input.action && input.action !== "start") {
          return json({ ok: false, code: "invalid_review_action" });
        }
      }
      if (!completed && depth === "quick")
        return json({
          ok: true,
          skipped: true,
          message:
            "No plan council is required for this quick request. Existing bound reviews may still be completed with their exact result version.",
        });
      if (!completed && degradedCapReached()) return degradedCapResponse();
      if (!completed && reviewBudget.used >= reviewBudget.max) return exhaustedReview();
      // A loop already shown to be non-converging (e.g. carried over from an
      // earlier request whose allowance was reset) must not buy another council.
      if (!completed) {
        const outcome = convergenceOutcome(false);
        if (outcome?.kind === "settled") return settledResponse(outcome.record);
        if (outcome?.kind === "stop") {
          reviewBudget.stopRequested = true;
          return json({
            ok: false,
            blocked: true,
            code: "plan_review_not_converging",
            nonConvergence: { reason: outcome.reason, detail: outcome.detail, policy: "stop" },
            reviewBudget: planReviewBudgetStatus(reviewBudget),
            review: buildFlowStatusPayload(cwd, depth).review,
            nextAction: "stop_and_report",
            message:
              "Plan review is not converging and the configured policy is `stop`: no further council is bought. Report the unresolved objections to the user.",
          });
        }
      }
      // Reserve synchronously before any await. A failed/cancelled review can
      // already have spent provider calls and does not refund this allowance.
      const revisionCycle = completed?.binding.revisionCycle ?? reviewBudget.used++;
      const reviewDepth = completed?.binding.depth ?? depth;
      if (!completed && reviewBudget.used >= reviewBudget.max) reviewBudget.stopRequested = true;
      if (opts.executionRole === "orchestrator" && !completed) {
        const receipt = await opts.startPlanReview!({ depth, revisionCycle, expectedCwd: cwd }, abortSignal);
        return json({
          ok: receipt.success,
          pending: receipt.success,
          receipt,
          reviewBudget: planReviewBudgetStatus(reviewBudget),
          nextAction: receipt.success ? "await_background_result" : "report_dispatch_failure",
          message:
            "No Flow verdict was applied. Read the completed review, verify its claims/evidence, then explicitly complete this exact result. Do not repeat dispatch to poll.",
        });
      }
      const host = getFlowLoopHost();
      const ctx = loopHostContext(cwd, sessionModelId, reviewDepth, {
        sessionId,
        abortSignal,
        revisionCycle,
        runPerspectiveFn: runTask
          ? taskToRunPerspectiveFn((request) => runTask(request, abortSignal), sessionModelId)
          : undefined,
        runDebate: completed
          ? async () => ({
              synthesis: completed.synthesis,
              degraded: completed.degraded,
              cost: completed.cost,
              budgetStop: completed.budgetStop,
            })
          : opts.runDebate
            ? (topic, contract) => opts.runDebate!(topic, abortSignal, contract)
            : undefined,
        beforeReviewPersist: completed?.assertCurrent,
        mainReviewAssessment: completed?.requiresAdjudication
          ? MainReviewAssessmentSchema.parse({
              assessment: input.assessment,
              decisions: input.decisions,
              jobId: input.jobId,
              resultVersion: input.resultVersion,
              revalidation: completed.revalidation,
            })
          : undefined,
      });
      const councilResult = await host.firePoint("plan:post", ctx);
      if (councilResult.overlayError)
        return json({ ok: false, code: "plan_review_failed", message: councilResult.overlayError });
      const reviewResult = await host.firePoint("plan-review:post", ctx);
      // F3 — a degraded council is never admission: not even by settlement on
      // this call. The rerun decides; settlement stays with healthy rounds.
      // N4 — from THIS call's plan:post result, never from PLAN-VERIFY on disk
      // (a path that writes no PLAN-VERIFY would otherwise echo a stale one).
      const councilOutcome = ctx.planCouncilResult;
      const degradedReview =
        councilOutcome?.verdict === "degraded"
          ? { phases: councilOutcome.degraded?.phases ?? [], rerunRequired: true as const }
          : null;
      // F3 I2 — it reviewed nothing, so it does not spend the review allowance:
      // refund the reservation and count it against the degraded-rerun cap
      // instead. Once per council job (a revalidation of a degraded council is
      // the same council); inline debates reserve per call.
      let degradedCapHit = false;
      if (degradedReview) {
        const jobKey = completed ? (completed.revalidation?.sourceJobId ?? input.jobId) : undefined;
        const seen = jobKey !== undefined && (reviewBudget.degradedJobs ?? []).includes(jobKey);
        if (!seen) {
          if (jobKey !== undefined) reviewBudget.degradedJobs = [...(reviewBudget.degradedJobs ?? []), jobKey];
          if (!completed?.revalidation) reviewBudget.used = Math.max(0, reviewBudget.used - 1);
          reviewBudget.degradedReruns = (reviewBudget.degradedReruns ?? 0) + 1;
        }
        degradedCapHit = degradedCapReached();
        reviewBudget.stopRequested = degradedCapHit || reviewBudget.used >= reviewBudget.max;
      }
      const settled =
        readState(cwd).planVerified || degradedReview
          ? null
          : convergenceOutcome(reviewBudget.used >= reviewBudget.max);
      const state = readState(cwd);
      if (state.planVerified) reviewBudget.stopRequested = false;
      const status = buildFlowStatusPayload(cwd, reviewDepth);
      return json({
        ...(completed
          ? {
              completedJobId: input.jobId,
              resultVersion: input.resultVersion,
              mainAssessment: input.assessment.trim(),
            }
          : {}),
        planReview: reviewResult,
        // FC3 — what the council behind this review spent (+ the optional work its budget skipped).
        ...(councilOutcome?.councilCost ? { councilCost: councilOutcome.councilCost } : {}),
        ...(councilOutcome?.budgetStop ? { councilBudgetStop: councilOutcome.budgetStop } : {}),
        review: status.review,
        gates: status.gates,
        planVerified: state.planVerified,
        phase: state.phase,
        reviewBudget: planReviewBudgetStatus(reviewBudget),
        ...(settled?.kind === "settled"
          ? { settlement: settled.record, nextAction: "execute_with_open_items", message: settled.record.message }
          : settled?.kind === "stop"
            ? { nonConvergence: { reason: settled.reason, detail: settled.detail, policy: "stop" } }
            : {}),
        ...(!state.planVerified && reviewBudget.used >= reviewBudget.max ? { nextAction: "stop_and_report" } : {}),
        ...(degradedReview
          ? {
              degraded: degradedReview,
              degradedReruns: { count: reviewBudget.degradedReruns ?? 0, cap: degradedRerunCap() },
              ...(degradedCapHit || reviewBudget.used >= reviewBudget.max ? { nextAction: "stop_and_report" } : {}),
              message:
                `DEGRADED: ${degradedReview.phases.join(", ")} — the council's leader control steps fell back to defaults, ` +
                "so its verdict is not plan admission (planVerified stays false). Its concerns are information only. " +
                // N3 — the advice must match nextAction.
                (degradedCapHit
                  ? `Degraded-council cap reached (${reviewBudget.degradedReruns}/${degradedRerunCap()}): stop and report that the council leader is failing; do not settle or execute.`
                  : reviewBudget.used >= reviewBudget.max
                    ? `The review allowance is spent (${reviewBudget.used}/${reviewBudget.max}): stop and report — no further council is bought, and a degraded review cannot settle the plan.`
                    : "The review allowance was not spent. Rerun required: start a fresh flow_plan_review once the leader provider is healthy."),
            }
          : {}),
      });
    },
  });
  return { ...flowPlanReview, strict: false };
}

function planReviewInputSchema(opts: FlowWorkflowToolOpts) {
  return jsonSchema({
    type: "object",
    properties:
      opts.executionRole === "orchestrator"
        ? {
            action: {
              type: "string",
              enum: ["start", "revalidate", "complete"],
              description: "start=council; revalidate=verify changed inputs; complete=main decisions.",
            },
            cwd: { type: "string", description: "Expected active workspace containing the plan." },
            jobId: { type: "string" },
            resultVersion: { type: "string" },
            reason: { type: "string" },
            planBody: { type: "string" },
            modelId: {
              type: "string",
              minLength: 1,
              description: "Revalidate only. Same-provider worker_models ID. Switch once on unsupported model.",
            },
            assessment: { type: "string" },
            decisions: {
              type: "array",
              description: "One per open finding.",
              items: {
                type: "object",
                properties: {
                  findingId: { type: "string" },
                  decision: { type: "string", enum: ["accept", "reject", "resolved", "defer"] },
                  rationale: { type: "string", minLength: 1 },
                  evidence: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
                },
                required: ["findingId", "decision", "rationale", "evidence"],
                additionalProperties: false,
              },
            },
          }
        : { cwd: { type: "string", description: "Expected active workspace containing the plan." } },
    additionalProperties: false,
  });
}
