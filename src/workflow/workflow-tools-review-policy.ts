/**
 * One job: the plan-review stopping policy shared by flow_plan, flow_plan_review,
 * flow_verify and flow_status — convergence/settlement, the settlement
 * announcement, the degraded-council and verify-council caps, and the reply for
 * an exhausted review allowance.
 */

import { logFlowNativeEvent } from "./ee-closure.js";
import {
  assessConvergence,
  currentWindow,
  newestReviewDegraded,
  readReviewRounds,
  type SettlementReason,
  type SettlementRecord,
  settlePlanReview,
} from "./plan-review-convergence.js";
import {
  planReviewBudgetStatus,
  resolveFlowVerifyCouncilCap,
  resolvePlanReviewDegradedRerunCap,
  resolvePlanReviewExhaustionPolicy,
} from "./review-budget.js";
import { buildFlowStatusPayload, readState } from "./workflow-engine.js";
import { type FlowToolBase, json } from "./workflow-tools-context.js";

export type FlowReviewPolicy = ReturnType<typeof createFlowReviewPolicy>;

export function createFlowReviewPolicy(ctx: FlowToolBase) {
  const { cwd, depth, sessionId, reviewBudget } = ctx;
  /**
   * Terminal outcome for a plan review that is not converging. Returns null when
   * the loop may continue (plan already admitted, no recorded non-pass review in
   * the current loop, or objections still changing within the allowance).
   */
  const convergenceOutcome = (
    budgetSpent: boolean,
  ):
    | { kind: "settled"; record: SettlementRecord }
    | { kind: "stop"; reason: SettlementReason; detail: string }
    | null => {
    if (readState(cwd).planVerified) return null;
    // F3 I2 — no settlement while the newest review is a degraded council's:
    // the current plan has no healthy review to settle on. With the allowance
    // spent that is a stop, never an admission.
    const newestDegraded = newestReviewDegraded(cwd);
    if (newestDegraded)
      return budgetSpent
        ? {
            kind: "stop",
            reason: "budget_exhausted",
            detail: `the newest review is a degraded council (${newestDegraded.phases.join(", ")}); settlement refused`,
          }
        : null;
    const rounds = readReviewRounds(cwd).rounds;
    const last = currentWindow(rounds).at(-1);
    if (!last) return null;
    const convergence = assessConvergence(rounds, { stallRounds: reviewBudget.max });
    const reason: SettlementReason | null = convergence.stalled
      ? convergence.reason
      : budgetSpent
        ? "budget_exhausted"
        : null;
    if (!reason) return null;
    const detail = convergence.stalled
      ? convergence.detail
      : `${convergence.trailingNonPass} consecutive non-pass review(s); ${convergence.detail}`;
    if (resolvePlanReviewExhaustionPolicy(cwd) === "stop") return { kind: "stop", reason, detail };
    const record = settlePlanReview({ cwd, reason, detail, openItems: last.openBlocking, budget: reviewBudget });
    // A settled plan is admitted: the tool loop must continue into execution.
    reviewBudget.stopRequested = false;
    announceSettlement(record, last.reviewId);
    return { kind: "settled", record };
  };
  const announceSettlement = (record: SettlementRecord, reviewId: string) => {
    logFlowNativeEvent(sessionId ?? "flow-native", {
      phase: readState(cwd).phase,
      depth,
      loopPoint: "plan:settle",
      planVerified: true,
      councilVerdict: `settled:${record.reason}`,
      councilConcernCount: record.openItems.length,
      reviewId,
    });
    const runtime = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent?: (e: unknown) => void }
      | undefined;
    try {
      runtime?.emitEvent?.({
        t: "event",
        kind: "toast",
        level: "warn",
        text: `Plan review settled (${record.reason}): proceeding with ${record.openItems.length} open item(s) — ${record.openItems
          .map((f) => f.id)
          .join(", ")}`,
      });
    } catch (err) {
      console.error(`[flow] plan settlement toast emit failed: ${(err as Error).message}`);
    }
  };
  const settledResponse = (record: SettlementRecord) => {
    const status = buildFlowStatusPayload(cwd, depth);
    return json({
      ok: true,
      planVerified: true,
      settlement: record,
      review: status.review,
      gates: status.gates,
      phase: readState(cwd).phase,
      reviewBudget: planReviewBudgetStatus(reviewBudget),
      nextAction: "execute_with_open_items",
      message: record.message,
    });
  };
  const degradedRerunCap = () => reviewBudget.degradedRerunCap ?? resolvePlanReviewDegradedRerunCap(cwd);
  const verifyCouncilCap = () => resolveFlowVerifyCouncilCap(cwd);
  const degradedCapReached = () => (reviewBudget.degradedReruns ?? 0) >= degradedRerunCap();
  /** F3 I2 — repeated degraded councils end in stop_and_report, never settlement. */
  const degradedCapResponse = () => {
    reviewBudget.stopRequested = true;
    return json({
      ok: false,
      blocked: true,
      code: "plan_review_degraded_cap",
      reviewBudget: planReviewBudgetStatus(reviewBudget),
      degradedReruns: { count: reviewBudget.degradedReruns ?? 0, cap: degradedRerunCap() },
      review: buildFlowStatusPayload(cwd, depth).review,
      nextAction: "stop_and_report",
      message:
        "The plan council came back DEGRADED (leader control steps fell back to defaults) too many times in this request. No further council is bought and the plan is not settled. Report the failing leader steps to the user.",
    });
  };
  const exhaustedReview = () => {
    if (readState(cwd).planVerified) {
      // Already admitted (council pass or host settlement): another council or a
      // plan rewrite is refused, but the request must not be stopped.
      return json({
        ok: false,
        code: "plan_review_budget_exhausted",
        planVerified: true,
        reviewBudget: planReviewBudgetStatus(reviewBudget),
        review: buildFlowStatusPayload(cwd, depth).review,
        nextAction: "execute",
        message:
          "The plan is already admitted; no further council or plan rewrite is bought. Proceed with the current plan and settle any open items in verification.",
      });
    }
    const outcome = convergenceOutcome(true);
    if (outcome?.kind === "settled") return settledResponse(outcome.record);
    reviewBudget.stopRequested = true;
    return json({
      ok: false,
      blocked: true,
      code: "plan_review_budget_exhausted",
      reviewBudget: planReviewBudgetStatus(reviewBudget),
      review: buildFlowStatusPayload(cwd, depth).review,
      nextAction: "stop_and_report",
      ...(outcome ? { nonConvergence: { reason: outcome.reason, detail: outcome.detail, policy: "stop" } } : {}),
      message:
        "Stop buying councils or ordinary plan rewrites. Read-only verification and main completion of an unchanged bound review remain available. For changed inputs, flow_plan_review(action=revalidate, jobId, resultVersion, reason, optional planBody) permits one independent verification per exact planning/source snapshot, without another council or allowance reset. Read the fresh dossier and supply per-finding main decisions. Failed/stale revalidation remains gated; report remaining evidence gaps. Never force execution or create a request to evade the allowance.",
    });
  };

  return {
    convergenceOutcome,
    announceSettlement,
    settledResponse,
    degradedRerunCap,
    verifyCouncilCap,
    degradedCapReached,
    degradedCapResponse,
    exhaustedReview,
  };
}
