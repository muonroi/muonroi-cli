/**
 * One job: the flow_verify tool — the host deliverable gate, the verify council
 * (with its degraded and attempt caps), VERIFY.md and the loop's verify point.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dynamicTool, jsonSchema, type Tool } from "ai";
import type { DeliverableReport as DeliverableGateReport } from "../orchestrator/deliverable-gate.js";
import type { TaskRequest, ToolResult } from "../types/index.js";
import { getFlowLoopHost, loopHostContext, taskToRunPerspectiveFn } from "./loop-host.js";
import { planningArtifact } from "./paths.js";
import type { PlanPerspective } from "./plan-council-prompts.js";
import { resolvePlanReviewExhaustionPolicy } from "./review-budget.js";
import { runVerifyCouncil } from "./verify-council.js";
import type { VerifyPerspective } from "./verify-council-prompts.js";
import { readVerifyCouncilState, writeVerifyCouncilState } from "./verify-council-state.js";
import { readState } from "./workflow-engine.js";
import { type FlowToolContext, json } from "./workflow-tools-context.js";
import { readImplementationDiff } from "./workflow-tools-diff.js";

/**
 * Adapts `taskToRunPerspectiveFn` (typed for plan-council `PlanPerspective`) to the verify
 * council's `VerifyPerspective` shape. Safe: `resolveFlowPerspectiveAgent` only special-cases
 * `id === "research"` (a plan-only id that never appears in `VerifyPerspectiveId`), so every
 * verify perspective routes to the same "verify" subagent regardless of id — only the id
 * value is threaded through for the task description string.
 */
function verifyRunPerspectiveFn(
  runTask: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>,
  sessionModelId: string,
): (prompt: string, p: VerifyPerspective) => Promise<string> {
  const planFn = taskToRunPerspectiveFn(runTask, sessionModelId);
  return (prompt, p) => planFn(prompt, p as unknown as PlanPerspective);
}

export function buildFlowVerifyTool(ctx: FlowToolContext): Tool {
  const { opts, cwd, depth, sessionModelId, sessionId, runTask, reviewBudget } = ctx;
  const { degradedRerunCap, verifyCouncilCap } = ctx.policy;
  return dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Record the whole-plan verification outcome. passed=true needs evidence from an executed check: dispatch an independent verify worker, cite its job id. Input-transforming goals need a source-vs-output sample. A pass lets context_load accept root_status=complete."
        : "Mark verify phase complete after tests/self-verify. Requires evidence when passed=true.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        passed: { type: "boolean", description: "true when tests/self-verify passed" },
        evidence: { type: "string", description: "Test/lint evidence summary (required when passed=true)" },
      },
      required: ["passed"],
      additionalProperties: false,
    }),
    execute: async (input: any, context) => {
      const abortSignal = context?.abortSignal;
      abortSignal?.throwIfAborted();
      const passed = input.passed === true;
      if (passed && !input.evidence?.trim()) {
        return json({
          ok: false,
          error: "flow_verify requires non-empty evidence when passed=true",
        });
      }

      // Layer 2: council adjudication ONLY when the deterministic floor passed at non-quick
      // depth. The council verdict OVERRIDES the model's self-reported `passed` — "tests green
      // but doesn't meet the goal" is caught here. A `passed=false` floor never reaches the
      // council (cheap: no LLM spend on an already-known failure).
      let effectivePassed = passed;
      let councilConcerns: string[] = [];
      // Host deliverable gate, before any council spend and at EVERY depth: the commits the goal asked
      // for, files the workers wrote that the repository ignores or does not track, source-vs-output
      // fidelity. The host measures these from the repository/filesystem; a model's evidence cannot
      // satisfy them.
      let deliverable: DeliverableGateReport | null = null;
      if (passed) {
        try {
          deliverable = (await opts.deliverableReport?.()) ?? null;
        } catch (err) {
          console.error(`[flow] verify deliverable report unavailable, not gating on it: ${(err as Error).message}`);
        }
        if (deliverable?.refusals.length) effectivePassed = false;
      }
      const deliverableConcerns = deliverable?.refusals ?? [];
      // F3 — a degraded verify council returns revise on every call and
      // flow_verify had no council attempt cap, so repeated degraded councils
      // would be paid for without any chance of a pass. At the degraded-rerun
      // cap no further verify council is bought: the verify fails and main is
      // told to stop and report.
      let verifyDegradedStop = false;
      // FC4 — set when the run's verify-council attempt cap is reached: no council is bought, and
      // the newest council's unresolved concerns stay OPEN (the cap never turns a revise into a pass).
      let verifyCapReached = false;
      let verifyCapCount = 0;
      let verifyCapLastVerdict: string | undefined;
      // Where a capped verify with nothing to carry points under the `proceed` policy (N3 / round 5):
      // "rereview" = the plan on disk has no admission a verdict applies to; "report_failures" = this
      // admission's councils never completed a verdict. null = proceed (with open items).
      let verifyCapRoute: "rereview" | "report_failures" | null = null;
      // What the cap message leads with (set where the cap fires; see verifyCapMessage).
      let verifyCapLead = "";
      // The attempt counter could not be persisted: nothing is bought, but this is NOT the cap.
      let verifyStateUnpersisted = false;
      // FC3/I4 — what the verify council spent, and the optional work its budget skipped.
      let verifyCostLine = "";
      let verifyBudgetStop: import("../council/types.js").CouncilBudgetStop | undefined;
      /**
       * FC4 — decide, for THIS plan's run, whether a verify council may be bought, and count the
       * attempt BEFORE buying it. True = blocked (cap reached, or the counter cannot be persisted:
       * fail CLOSED rather than buy councils without a count). The cap stops BUYING councils; it
       * never converts the newest council's verdict: a pass is carried only when that council
       * passed, a plan is on record, AND the exhaustion policy lets the run proceed — otherwise
       * its concerns (or the absence of any verdict) stay open and no pass is recorded.
       */
      let verifyStateBefore: ReturnType<typeof readVerifyCouncilState> | undefined;
      const verifyCouncilBlocked = (): boolean => {
        const state = readVerifyCouncilState(cwd);
        verifyStateBefore = state;
        const capped = state.runs >= verifyCouncilCap();
        const persisted =
          capped ||
          writeVerifyCouncilState(cwd, {
            planDigest: state.planDigest,
            admission: state.admission ?? null,
            runs: state.runs + 1,
            ...(state.last ? { last: state.last } : {}),
          });
        if (!capped && persisted) return false;
        if (!capped) {
          effectivePassed = false;
          verifyStateUnpersisted = true;
          councilConcerns = [
            "The verify-council attempt counter could not be persisted, so no council is bought (fail closed) and no pass is recorded without council adjudication. Make the planning directory writable and rerun flow_verify.",
          ];
          return true;
        }
        verifyCapReached = true;
        verifyCapCount = state.runs;
        verifyCapLastVerdict = state.last?.verdict;
        const policyStop = resolvePlanReviewExhaustionPolicy(cwd) === "stop";
        // Round 5 — a pass is carried only onto a plan that plan review admitted: flow_plan (and a
        // revise review / revalidation) writes `Plan Verified: no` without a new admission, so the
        // counter and its last verdict carry, but that pass judged a plan that is no longer admitted.
        const planAdmitted = readState(cwd).planVerified;
        if (capped && state.last?.verdict === "pass" && state.planDigest !== null && planAdmitted && !policyStop) {
          verifyCapLead = "The newest council passed; that verdict stands. ";
          return true;
        }
        effectivePassed = false;
        if (state.last?.verdict === "pass") {
          verifyCapLead = "The newest council passed, but that pass is not re-recorded here. ";
          councilConcerns = [
            policyStop
              ? "The newest verify council passed, but the exhaustion policy is stop: no pass is recorded once the verify-council cap is reached. Stop and report; the council's pass is stated, not re-recorded."
              : state.planDigest === null
                ? "No PLAN.md is on record, so a verify-council pass cannot be carried: it judged a plan that is not there."
                : "The newest verify council passed, but the current plan is not admitted (STATE says Plan Verified: no; it was rewritten or sent back since that council ran), so that pass is not carried onto it. Re-run plan review; a newly admitted plan starts a fresh verify-council counter.",
          ];
          if (state.planDigest !== null && !planAdmitted) verifyCapRoute = "rereview";
        } else {
          verifyCapLead = state.last
            ? `The newest council's verdict (${state.last.verdict}) is NOT converted into a pass: its concerns stay OPEN and are listed below. `
            : "No verify council verdict is on record for this plan, so nothing is carried and no pass is recorded. ";
          councilConcerns = state.last
            ? state.last.concerns.length
              ? state.last.concerns
              : [`The last verify council returned ${state.last.verdict} without itemised concerns.`]
            : state.admission
              ? [
                  "The verify-council attempts for this plan admission are spent, but no verify council completed a verdict for this admission (each attempt failed or was interrupted before recording one). Stop and report the verify-council failures; do not claim the goal verified.",
                ]
              : [
                  "No verify council verdict is on record for this plan (it changed since the councils ran, and no plan review has admitted it since): the attempts are spent and none of them judged this plan. Re-run plan review; a newly admitted plan starts a fresh verify-council counter.",
                ];
          // N3 — with no verdict to carry there are no concerns to "proceed with". Without an
          // admission the way forward is plan review; with one, its councils failed: report that.
          if (!state.last) verifyCapRoute = state.admission ? "report_failures" : "rereview";
        }
        return true;
      };
      if (effectivePassed && depth !== "quick" && (reviewBudget.degradedVerifyRuns ?? 0) >= degradedRerunCap()) {
        effectivePassed = false;
        verifyDegradedStop = true;
        councilConcerns = [
          `Verify council came back DEGRADED ${reviewBudget.degradedVerifyRuns} time(s) in this request (cap ${degradedRerunCap()}); no further verify council is bought. Stop and report the failing council leader steps.`,
        ];
      } else if (effectivePassed && depth !== "quick" && verifyCouncilBlocked()) {
        // verifyCouncilBlocked() has set the cap fields; nothing is bought.
      } else if (effectivePassed && depth !== "quick") {
        // The attempt was counted (runs + 1) by verifyCouncilBlocked(); `before` is the state it read.
        const before = verifyStateBefore ?? readVerifyCouncilState(cwd);
        try {
          const diff = readImplementationDiff(cwd);
          let workerEvidence = "";
          try {
            workerEvidence = (await opts.verifyWorkerEvidence?.()) ?? "";
          } catch (err) {
            // The council still runs on main's evidence; a missing host block is logged, not fatal.
            console.error(`[flow] verify-council host worker evidence unavailable: ${(err as Error).message}`);
          }
          // Deliverable facts first: the council's host-evidence cap must never crowd them out.
          const hostEvidence = [deliverable?.evidence, workerEvidence].filter(Boolean).join("\n\n");
          const council = await runVerifyCouncil({
            cwd,
            sessionModelId,
            depth,
            evidence: input.evidence?.trim(),
            diff,
            hostEvidence,
            abortSignal,
            runPerspectiveFn: runTask
              ? verifyRunPerspectiveFn((request) => runTask(request, abortSignal), sessionModelId)
              : undefined,
            // Carries the council record's `degraded` (F3 I3): a degraded verify council never passes.
            runDebate: opts.runDebate ? (topic, contract) => opts.runDebate!(topic, abortSignal, contract) : undefined,
          });
          // A council that was skipped bought nothing: it is not an attempt against the cap.
          // Otherwise remember its verdict: at the cap its open concerns are carried, not replaced.
          // Filed under the admission/digest the council was bought for (`before`), not whatever
          // the ledger or PLAN.md says now.
          writeVerifyCouncilState(
            cwd,
            council.skipped
              ? before
              : {
                  planDigest: before.planDigest,
                  admission: before.admission ?? null,
                  runs: before.runs + 1,
                  last: { verdict: council.verdict, concerns: council.concerns },
                },
          );
          verifyCostLine = council.costLine ?? "";
          verifyBudgetStop = council.budgetStop;
          if (!council.skipped && council.verdict !== "pass") {
            effectivePassed = false;
            councilConcerns = council.concerns;
          }
          if (council.verdictSource === "degraded") {
            reviewBudget.degradedVerifyRuns = (reviewBudget.degradedVerifyRuns ?? 0) + 1;
            verifyDegradedStop = reviewBudget.degradedVerifyRuns >= degradedRerunCap();
          }
        } catch (err) {
          // Fail OPEN — a council wiring failure must not block a genuinely-passing verify;
          // honor the deterministic floor's verdict. Log per No-Silent-Catch.
          console.error(`[flow] verify-council wiring failed, honoring deterministic floor: ${(err as Error).message}`);
          abortSignal?.throwIfAborted();
        }
      }

      abortSignal?.throwIfAborted();
      const { verdictLine, verifyCapPolicy, verifyCapMessage, verifyCapNextAction, verifyStateMessage, concernBlock } =
        describeVerification({
          cwd,
          effectivePassed,
          verifyCapReached,
          verifyCapCount,
          verifyCouncilCap,
          verifyCapLead,
          verifyCapRoute,
          verifyStateUnpersisted,
          verifyCostLine,
          verifyBudgetStop,
          deliverableConcerns,
          councilConcerns,
        });
      if (
        input.evidence?.trim() ||
        councilConcerns.length ||
        deliverableConcerns.length ||
        verifyCapReached ||
        verifyStateUnpersisted
      ) {
        const verifyPath = planningArtifact(cwd, "VERIFY.md");
        const verifyBody = `${verdictLine}\n\n${input.evidence?.trim() ?? ""}${concernBlock}\n`;
        // An unchanged record is not rewritten: its mtime is the run's progress signal (the
        // /ideal autopilot), and a capped flow_verify repeating itself must not look like progress.
        if (!existsSync(verifyPath) || readFileSync(verifyPath, "utf8") !== verifyBody)
          writeFileSync(verifyPath, verifyBody, "utf8");
      }

      const host = getFlowLoopHost();
      const ctx = loopHostContext(cwd, sessionModelId, depth, {
        sessionId,
        verifyPassed: effectivePassed,
        abortSignal,
        verifyEvidence: {
          evidence: input.evidence?.trim(),
          evidenceChars: input.evidence?.length ?? 0,
          passed: effectivePassed,
        },
      });
      const verifyResult = await host.onVerifyComplete(ctx);
      return json({
        ok: true,
        phase: effectivePassed ? "review" : "debug",
        passed: effectivePassed,
        councilConcerns,
        ...(verifyDegradedStop
          ? {
              degradedVerifyRuns: { count: reviewBudget.degradedVerifyRuns ?? 0, cap: degradedRerunCap() },
              nextAction: "stop_and_report",
            }
          : {}),
        ...(verifyCapReached
          ? {
              verifyCouncilCap: { count: verifyCapCount, cap: verifyCouncilCap() },
              nextAction: verifyCapNextAction,
              message: verifyCapMessage,
            }
          : {}),
        ...(verifyStateUnpersisted
          ? {
              verifyCouncilState: { persisted: false },
              nextAction: verifyCapPolicy === "stop" ? "stop_and_report" : "retry",
              message: verifyStateMessage,
            }
          : {}),
        ...(verifyCostLine ? { councilCost: verifyCostLine } : {}),
        ...(verifyBudgetStop ? { councilBudgetStop: verifyBudgetStop } : {}),
        ...(deliverableConcerns.length
          ? {
              deliverableRefusals: deliverableConcerns,
              message: `Refused to record a pass: ${deliverableConcerns.join(" ")}`,
            }
          : {}),
        loop: verifyResult,
      });
    },
  });
}

/** Describe the observed verification outcome without buying a council or writing workflow state. */
function describeVerification({
  cwd,
  effectivePassed,
  verifyCapReached,
  verifyCapCount,
  verifyCouncilCap,
  verifyCapLead,
  verifyCapRoute,
  verifyStateUnpersisted,
  verifyCostLine,
  verifyBudgetStop,
  deliverableConcerns,
  councilConcerns,
}: {
  cwd: string;
  effectivePassed: boolean;
  verifyCapReached: boolean;
  verifyCapCount: number;
  verifyCouncilCap: FlowToolContext["policy"]["verifyCouncilCap"];
  verifyCapLead: string;
  verifyCapRoute: "rereview" | "report_failures" | null;
  verifyStateUnpersisted: boolean;
  verifyCostLine: string;
  verifyBudgetStop: import("../council/types.js").CouncilBudgetStop | undefined;
  deliverableConcerns: readonly string[];
  councilConcerns: readonly string[];
}) {
  const verdictLine = effectivePassed ? "verdict: pass" : "verdict: fail";
  // FC4 — mirrors the plan-review exhaustion policy: `proceed` carries on, `stop` ends and reports.
  const verifyCapPolicy = resolvePlanReviewExhaustionPolicy(cwd);
  const verifyCapMessage = verifyCapReached
    ? `Verify-council cap reached (${verifyCapCount}/${verifyCouncilCap()}): no further verify council is bought for this run. ` +
      verifyCapLead +
      (verifyCapPolicy === "stop"
        ? "Stop and report this to the user, naming the open concerns."
        : effectivePassed
          ? "Proceed."
          : verifyCapRoute === "rereview"
            ? "Re-run plan review (flow_plan_review): a newly admitted plan starts a fresh verify-council counter. Do not claim the goal verified."
            : verifyCapRoute === "report_failures"
              ? "Stop and report the verify-council failures to the user; do not claim the goal verified."
              : "Proceed with the open concerns stated as open in the report; do not claim the goal verified.")
    : "";
  const verifyCapNextAction = verifyCapReached
    ? verifyCapPolicy === "stop"
      ? "stop_and_report"
      : effectivePassed
        ? "proceed"
        : verifyCapRoute === "rereview"
          ? "rerun_plan_review"
          : verifyCapRoute === "report_failures"
            ? "stop_and_report"
            : "proceed_with_open_items"
    : undefined;
  const verifyStateMessage = verifyStateUnpersisted
    ? "The verify-council attempt counter could not be persisted, so no council was bought (fail closed) and no pass is recorded. " +
      (verifyCapPolicy === "stop"
        ? "Stop and report this to the user."
        : "Make the planning directory writable, then retry flow_verify.")
    : "";
  const councilBudgetNote = [
    verifyCostLine,
    verifyBudgetStop
      ? `Council budget stop: optional steps skipped (${verifyBudgetStop.skipped.join(", ")}); this review is bounded, not exhaustive.`
      : "",
  ].filter(Boolean);
  const concernBlock =
    (verifyCapReached ? `\n\n## Verify council\n${verifyCapMessage}` : "") +
    (verifyStateUnpersisted ? `\n\n## Verify council\n${verifyStateMessage}` : "") +
    (councilBudgetNote.length ? `\n\n## Verify council cost\n${councilBudgetNote.join("\n")}` : "") +
    (deliverableConcerns.length
      ? `\n\n## Host deliverable check (unmet; measured from git and the filesystem)\n${deliverableConcerns.map((c) => `- ${c}`).join("\n")}`
      : "") +
    (councilConcerns.length ? `\n\n## Council concerns\n${councilConcerns.map((c) => `- ${c}`).join("\n")}` : "");
  return { verdictLine, verifyCapPolicy, verifyCapMessage, verifyCapNextAction, verifyStateMessage, concernBlock };
}
