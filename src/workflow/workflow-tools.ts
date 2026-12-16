import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { dynamicTool, jsonSchema, type ToolSet } from "ai";
import { runAnchoredStateRoot } from "../flow/run-root.js";
import type { DeliverableReport as DeliverableGateReport } from "../orchestrator/deliverable-gate.js";
import type { ExecutionRole } from "../orchestrator/orchestration-policy.js";
import { canonicalize } from "../tools/write-scope.js";
import type { TaskRequest, ToolResult } from "../types/index.js";
import type { AsyncPlanReviewHost, CompletedPlanReview } from "./async-plan-review.js";
import { ensurePlanningWorkspace } from "./config-bridge.js";
import { logFlowNativeEvent } from "./ee-closure.js";
import { isFlowNativeEnabled } from "./flags.js";
import { getFlowLoopHost, loopHostContext, taskToRunPerspectiveFn } from "./loop-host.js";
import { planningArtifact, planningRoot } from "./paths.js";
import type { PlanDebateResult } from "./plan-council.js";
import type { PlanPerspective } from "./plan-council-prompts.js";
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
  createPlanReviewBudget,
  type PlanReviewBudget,
  planReviewBudgetStatus,
  resolveFlowVerifyCouncilCap,
  resolvePlanReviewDegradedRerunCap,
  resolvePlanReviewExhaustionPolicy,
} from "./review-budget.js";
import { MainReviewAssessmentSchema } from "./review-findings.js";
import { runVerifyCouncil } from "./verify-council.js";
import type { VerifyPerspective } from "./verify-council-prompts.js";
import { readVerifyCouncilState, writeVerifyCouncilState } from "./verify-council-state.js";
import {
  advancePhase,
  buildFlowStatusPayload,
  canExecute,
  canShip,
  readState,
  setStateField,
} from "./workflow-engine.js";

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

function json(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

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

/**
 * Pathspec excludes (relative to the git toplevel, forward slashes) for the FLOW host's OWN state
 * trees: the resolved planning root (`.planning`, `.muonroi-flow/planning`, or a `MUONROI_STATE_DIR` /
 * `stateDir` override) and `.muonroi-flow/`. Those edits are host bookkeeping, not the task's work, so
 * they must not reach the verify council as "the implementation". A tree outside the repo needs no
 * exclude. Returns [] when the toplevel cannot be resolved.
 */
export function flowStateExcludePathspecs(cwd: string): string[] {
  // cwd's location inside the repo as git spells it ("" at the top, "sub/" below). Every root is
  // measured from cwd and re-anchored on this prefix; git's absolute toplevel is NEVER compared with
  // a node path: the two spell the same directory differently (macOS /var vs /private/var, the
  // Windows runner's 8.3 RUNNER~1 vs runneradmin), which made every root look outside the repo and
  // dropped all excludes (ci-matrix macOS + windows, 2026-11-11, implementation-diff.test.ts).
  let prefix: string;
  try {
    prefix = execFileSync("git", ["rev-parse", "--show-prefix"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    console.error(`[flow] verify-council git prefix lookup failed: ${(err as Error).message}`);
    return [];
  }
  const roots = new Set<string>();
  try {
    roots.add(planningRoot(cwd));
  } catch (err) {
    console.error(`[flow] verify-council planning root lookup failed: ${(err as Error).message}`);
  }
  roots.add(join(cwd, ".muonroi-flow"));
  const base = canonicalize(cwd);
  const excludes = new Set<string>([":(top,exclude).muonroi-flow"]);
  for (const root of roots) {
    const rel = relative(base, canonicalize(root));
    if (isAbsolute(rel)) continue; // another drive: outside the repo
    const fromTop = posix.normalize(prefix + rel.split(sep).join("/"));
    // The repo itself, or outside it: nothing in the diff can live there.
    if (fromTop === "." || fromTop === ".." || fromTop.startsWith("../")) continue;
    excludes.add(`:(top,exclude)${fromTop}`);
  }
  return [...excludes];
}

/**
 * Best-effort implementation diff for the verify council: `git diff HEAD` minus the FLOW host's own
 * state trees (see `flowStateExcludePathspecs`). Never throws. A capture failure returns a non-empty
 * marker, NOT "": an empty diff tells the council the plan changed no files (analysis deliverable),
 * which would be a false claim about an implementation whose diff merely could not be read.
 */
export function readImplementationDiff(cwd: string): string {
  try {
    const excludes = flowStateExcludePathspecs(cwd);
    const args = ["diff", "HEAD", ...(excludes.length ? ["--", ":(top)", ...excludes] : [])];
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[flow] verify-council diff capture failed: ${message}`);
    return `(implementation diff unavailable: git diff failed: ${message.split("\n")[0]})`;
  }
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

function flowWorkspaceMismatch(cwd: string, requested: unknown): string | undefined {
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

function registerWorkspaceFlowTools(tools: ToolSet, opts: FlowWorkflowToolOpts): ToolSet {
  const depth = opts.depth ?? "standard";
  const { cwd, sessionModelId, sessionId, runTask } = opts;
  const reviewBudget = opts.planReviewBudget ?? createPlanReviewBudget(cwd);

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

  tools.flow_status = dynamicTool({
    description:
      "Read machine-readable native Muonroi Flow JSON: phase, gates, review concerns/artifact/nextAction, progress and completion scope. Plan approval is not implementation completion; recorded verification is not proof of whole-goal coverage or freshness. STATE.md is human-readable storage, not the gate JSON API. Pure read — does not advance phase or write state.",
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
    const flowPlanReview = dynamicTool({
      description:
        opts.executionRole === "orchestrator"
          ? "Start a background plan council; returns immediately. Read result and dossier via delegation_read, verify claims, then complete with jobId/resultVersion, assessment and per-finding decisions. Changed plan: action=revalidate (original jobId/resultVersion, reason, optional planBody) runs one independent verify worker; complete it the same way."
          : "Run multi-perspective plan council (research + skeptic at standard; full council at heavy). Mandatory before flow_execute at standard/heavy depth.",
      inputSchema: jsonSchema({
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
      }),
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
    tools.flow_plan_review = { ...flowPlanReview, strict: false };
  }

  tools.flow_execute = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Record the move to the execute phase after plan-verify pass (or settlement). Runs no code: dispatch the implementation to workers with task/delegate."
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

  tools.flow_verify = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Record the verification outcome of the whole plan. passed=true needs evidence from an executed check: dispatch an independent verify worker, then summarise its result here (cite its job id); your own reading is not evidence. When the goal transforms an input (convert/migrate/port/extract), the evidence must include a source-vs-output comparison of sampled passages (escaping, entities, identifiers), not only counts. At standard/heavy depth the verify council adjudicates goal achievement and its verdict overrides passed. A recorded pass (VERIFY.md verdict: pass) is what lets context_load accept root_status=complete."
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

  tools.flow_ship = dynamicTool({
    description:
      opts.executionRole === "orchestrator"
        ? "Record delivery after a recorded flow_verify pass — writes .planning/SHIP.md (notes and a suggested commit message only; it commits and pushes nothing)."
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
