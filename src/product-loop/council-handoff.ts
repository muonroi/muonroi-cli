/**
 * The handoff from the council FSM (loop-driver) to the sprint drivers: announce
 * a non-approved driver result instead of ending silently, load the ProductSpec
 * scoping wrote into roadmap.md, and build the backlog + sprint plan (idempotent,
 * with a synthetic plan when either build fails).
 *
 * One job: turn a council outcome into sprint input. Used by start and resume.
 */
import * as path from "node:path";
import { resolveLeaderModel } from "../council/leader.js";
import { readArtifact } from "../flow/artifact-io.js";
import type { StreamChunk } from "../types/index.js";
import { buildBacklog } from "./backlog-builder.js";
import { readBacklog, writeBacklog } from "./backlog-store.js";
import type { DriverContext, DriverResult } from "./loop-driver.js";
import { applySprintAssignments, planSprints } from "./sprint-planner.js";
import { readSprintPlan, setActiveSprint, writeSprintPlan } from "./sprint-store.js";
import type { ImplementationPlanArtifact, ProductSpec } from "./types.js";

/**
 * Announce a non-approved loop-driver outcome before returning it.
 *
 * `runLoopDriver` signals every non-approved terminal state by RETURNING a
 * `DriverResult` — it does not throw — so the `catch` arms at both call sites
 * never see one. Before this helper existed both sites did a bare
 * `return { ...driverResult }`, yielding nothing: the orchestrator's `for await`
 * ended normally, the TUI got no error chunk, no toast and no terminal event,
 * and the run was indistinguishable from a hang.
 *
 * Measured on run `mtmrm9c667d4` (2026-09-04): scoping's `JSON.parse` threw on a
 * synthesis completion truncated at the provider's 4096-token output ceiling,
 * the driver returned `failed_to_synthesize_spec`, and the session emitted zero
 * further chunks, events or LLM calls for 32 minutes while the UI still showed
 * `loop:scoping` active. Every bail reason now routes through here.
 */
export function* announceDriverBail(result: DriverResult | undefined, runId: string): Generator<StreamChunk> {
  const detail = result?.detail ?? result?.reason ?? "unknown reason";
  if (!result || result.stage === "error") {
    yield {
      type: "error",
      error: true,
      content: `/ideal run ${runId} stopped before sprints: ${detail}`,
    } as unknown as StreamChunk;
    return;
  }
  yield {
    type: "content",
    content: `\n> /ideal run ${runId} stopped before sprints: ${detail}\n`,
  } as StreamChunk;
}

export async function loadProductSpec(
  flowDir: string,
  runId: string,
  idea: string,
  stack?: string,
): Promise<ProductSpec> {
  const runDir = path.join(flowDir, "runs", runId);
  const roadmap = await readArtifact(runDir, "roadmap.md");
  const raw = roadmap?.sections.get("Product Specification") ?? "";
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as Partial<ProductSpec>;
      return {
        idea: parsed.idea ?? idea,
        persona: parsed.persona ?? "users",
        mvp: parsed.mvp ?? [],
        phase2: parsed.phase2 ?? [],
        architecture: parsed.architecture ?? "",
        ioContract: parsed.ioContract ?? "",
        folderStructure: parsed.folderStructure ?? "",
        sprintEstimate: parsed.sprintEstimate ?? 1,
        costEstimate: parsed.costEstimate ?? 1,
        stack: parsed.stack ?? stack,
        createdAt: parsed.createdAt ? new Date(parsed.createdAt) : new Date(),
      };
    } catch {
      /* fall through */
    }
  }
  return {
    idea,
    persona: "users",
    mvp: [],
    phase2: [],
    architecture: "",
    ioContract: "",
    folderStructure: "",
    sprintEstimate: 1,
    costEstimate: 1,
    stack,
    createdAt: new Date(),
  };
}

/**
 * A2 — Build Backlog + Sprint Plan after the council debate has produced a ProductSpec.
 *
 * Idempotent: skips if backlog.json / sprint-plan.json already exist on disk
 * (safe for resume flows that re-enter runStart after a crash).
 *
 * Returns the sprintCount + sprintIds that were committed (new or pre-existing),
 * for use in the sprint-plan-committed harness event.
 *
 * Model selection: delegates to backlog-builder.ts + sprint-planner.ts which both
 * use pickCouncilTaskModel — NO hardcoded model ids here.
 */
export async function buildBacklogAndSprintPlan(args: {
  flowDir: string;
  runId: string;
  productSpec: ProductSpec;
  ctx: DriverContext;
  sessionModelId: string;
  /** Only sizes the synthetic fallback plan when no real plan could be built — never a ceiling. */
  maxSprints?: number;
  onChunk: (chunk: StreamChunk) => void;
}): Promise<{ sprintCount: number; sprintIds: string[] }> {
  const { flowDir, runId, productSpec, ctx, sessionModelId } = args;
  // Size of the synthetic plan used only when no real plan could be built. One
  // sprint when the user set no ceiling — the loop itself decides how many run.
  const maxSprints = typeof args.maxSprints === "number" && args.maxSprints >= 1 ? args.maxSprints : 1;

  // ── Check idempotency ──────────────────────────────────────────────────────
  const existingBacklog = await readBacklog(flowDir, runId).catch(() => null);
  const existingPlan = await readSprintPlan(flowDir, runId).catch(() => null);

  if (existingBacklog && existingPlan) {
    // Already built — return existing sprint ids for the harness event.
    const ids = existingPlan.sprints.map((s) => s.id);
    return { sprintCount: ids.length, sprintIds: ids };
  }

  // ── Derive ImplementationPlanArtifact from ProductSpec ────────────────────
  // ProductSpec.mvp is a string[] of feature titles. Map each to a mvp_definition
  // entry. This avoids an extra LLM call — the council debate has already produced
  // the plan text; we just need to structure it for the backlog builder.
  const implementationPlan: ImplementationPlanArtifact = {
    mvp_definition: productSpec.mvp.map((feature) => ({
      feature,
      included_in_v1: "yes" as const,
    })),
    acceptance_criteria: [], // council debate artifacts are in delegations.md; keep empty here
    entities: [],
    endpoints: [],
  };

  const leaderModelId = resolveLeaderModel(sessionModelId);

  // ── Build Backlog ──────────────────────────────────────────────────────────
  let backlog = existingBacklog;
  if (!backlog) {
    try {
      // Build ClarifiedSpec from persisted project context (written by loop-driver).
      const { readProjectContext } = await import("./discovery-persistence.js");
      const { clarifiedSpecFromContext } = await import("./gather.js");
      const projectContext = await readProjectContext(flowDir, runId);
      const clarifiedSpec = projectContext
        ? clarifiedSpecFromContext(projectContext)
        : {
            problemStatement: productSpec.idea,
            constraints: [],
            successCriteria: productSpec.mvp,
            scope: productSpec.idea,
            rawQA: [],
            resolved: {} as Record<string, "answered" | "unspecified" | "skipped">,
          };

      backlog = await buildBacklog({
        runId,
        productSlug: productSpec.idea.slice(0, 40).replace(/\s+/g, "-").toLowerCase(),
        spec: clarifiedSpec,
        implementationPlan,
        llm: ctx.llm,
        leaderModelId,
        costAware: false, // /ideal: no spend-driven model downshift (user decision: no limits)
      });
      await writeBacklog(flowDir, runId, backlog);
    } catch (err) {
      // Non-fatal: sprint-runner has a backlog fallback (backlogAnchor="" when null).
      const msg = err instanceof Error ? err.message : String(err);
      args.onChunk({ type: "content", content: `\n> [backlog] Build skipped: ${msg}\n` } as StreamChunk);
      // Return a synthetic single-sprint plan so the harness event fires correctly.
      const sprintIds = Array.from({ length: maxSprints }, (_, i) => `sprint-${i + 1}`);
      return { sprintCount: maxSprints, sprintIds };
    }
  }

  // ── Plan Sprints ───────────────────────────────────────────────────────────
  let plan = existingPlan;
  if (!plan) {
    try {
      plan = await planSprints({
        runId,
        backlog,
        llm: ctx.llm,
        leaderModelId,
        costAware: false, // /ideal: no spend-driven model downshift (user decision: no limits)
        targetEffortPerSprint: 8,
      });
      await writeSprintPlan(flowDir, runId, plan);
      // Update each BacklogItem with status="in_sprint" + assigned_sprint.
      await applySprintAssignments(flowDir, runId, plan);
    } catch (err) {
      // Non-fatal: build a synthetic plan from maxSprints.
      const msg = err instanceof Error ? err.message : String(err);
      args.onChunk({ type: "content", content: `\n> [sprint-plan] Build skipped: ${msg}\n` } as StreamChunk);
      const sprintIds = Array.from({ length: maxSprints }, (_, i) => `sprint-${i + 1}`);
      return { sprintCount: maxSprints, sprintIds };
    }
  }

  // ── Set Sprint 1 Active ────────────────────────────────────────────────────
  if (plan.sprints.length > 0 && !plan.activeSprintId) {
    try {
      const firstSprintId = plan.sprints[0]!.id;
      await setActiveSprint(flowDir, runId, firstSprintId);
    } catch {
      /* non-fatal */
    }
  }

  const ids = plan.sprints.map((s) => s.id);
  return {
    sprintCount: ids.length || maxSprints,
    sprintIds: ids.length > 0 ? ids : Array.from({ length: maxSprints }, (_, i) => `sprint-${i + 1}`),
  };
}
