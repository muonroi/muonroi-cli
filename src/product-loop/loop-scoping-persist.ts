/**
 * Where runLoopDriver persists the synthesized ProductSpec: the spec-layout
 * check, roadmap.md, the decision workflow event, the debate-inputs cleanup,
 * the milestone/phase hierarchy index and tasks.json.
 */
import { deleteDebateInputs } from "../council/debate-checkpoint.js";
import { fireAndForgetWorkflowEvent } from "../ee/workflow-event.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { ensureRunScoped } from "../flow/hierarchy.js";
import { writeSpecLayoutCheck } from "../flow/run-artifacts.js";
import type { LayoutConvention } from "./layout-convention.js";
import { type LoopDriverEnv, logLoopEvent } from "./loop-driver-env.js";
import { checkSpecLayout } from "./spec-layout-check.js";
import { deriveTasksFromSpec, writeTasks } from "./typed-artifacts.js";
import type { ProductSpec } from "./types.js";

/**
 * Clamp a title for the milestone/phase index (F12): truncate at a word
 * boundary when possible and strip trailing punctuation/whitespace so a raw
 * slice can't leave a dangling "(" or a half word. Falls back to a hard slice
 * for a single long token.
 */
export function clampTitle(raw: string, max: number): string {
  const s = (raw ?? "").trim();
  if (s.length <= max) return s.replace(/[\s([{<"'.,;:–—-]+$/u, "").trim() || s;
  const hard = s.slice(0, max);
  const lastSpace = hard.lastIndexOf(" ");
  const base = lastSpace >= Math.floor(max * 0.6) ? hard.slice(0, lastSpace) : hard;
  return base.replace(/[\s([{<"'.,;:–—-]+$/u, "").trim() || hard.trim();
}

export async function persistProductSpec(
  env: LoopDriverEnv,
  args: { productSpec: ProductSpec; layoutConvention: LayoutConvention | null },
): Promise<void> {
  const { ctx, runDir } = env;
  const { productSpec, layoutConvention } = args;
  // S7 — deterministic post-check on the EMITTED spec. Prompt text
  // alone already failed on this exact bug class (see spec-layout-
  // check.ts), so validate the model's actual
  // `folderStructure` against the same `layoutConvention` used to build
  // the synthesis prompt (loop-scoping-synthesis.ts), rather than trusting
  // the model followed it.
  // Report-only against the spec text itself — roadmap.md is never
  // rewritten. On "mismatch" the finding is persisted next to the spec
  // (spec-layout-check.json) so sprint-runner.ts can fold a correction
  // line into the per-sprint planner's context.
  try {
    const specLayoutResult = checkSpecLayout(productSpec.folderStructure, layoutConvention);
    if (specLayoutResult.status === "mismatch") {
      console.error(
        `[loop-driver] spec-layout-check: folderStructure mismatched the observed layout convention (run ${ctx.runId})`,
        specLayoutResult.findings,
      );
    }
    logLoopEvent(ctx, "spec_layout_check", {
      phase: "scoping",
      status: specLayoutResult.status,
      findingsCount: specLayoutResult.findings.length,
    });
    await writeSpecLayoutCheck(ctx.flowDir, ctx.runId, specLayoutResult);
  } catch (err) {
    console.error(
      `[loop-driver] spec-layout-check failed for run ${ctx.runId}: ${err instanceof Error ? err.message : String(err)}`,
      err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
    );
  }

  // Write ProductSpec to roadmap.md (human-readable surface).
  const roadmapMap = (await readArtifact(runDir, "roadmap.md")) ?? { preamble: "", sections: new Map() };
  roadmapMap.sections.set("Product Specification", JSON.stringify(productSpec, null, 2));
  await writeArtifact(runDir, "roadmap.md", roadmapMap);

  // Part C — the synthesized spec IS the council's decision. Persist it as
  // a workflow_decision experience so future runs don't re-litigate a
  // settled architectural/scoping choice.
  fireAndForgetWorkflowEvent({
    kind: "decision",
    phaseRef: `runs/${ctx.runId}#scoping`,
    sessionId: ctx.sessionId ?? ctx.runId,
    text: `Scoped "${ctx.idea.slice(0, 120)}": ${(productSpec?.architecture ?? "").slice(0, 400)}`,
    payload: {
      persona: productSpec?.persona ?? null,
      mvp: productSpec?.mvp ?? [],
      sprintEstimate: productSpec?.sprintEstimate ?? null,
    },
  });

  // C-v2 — debate + scoping are done and the spec is persisted, so the
  // cross-session resume inputs are obsolete (the checkpoint was already
  // deleted by runDebate on completion). Clean them up so a later
  // `/ideal resume` of this run does not re-enter the debate FSM.
  await deleteDebateInputs(runDir);

  // Hierarchy index — place this run under a milestone (the product idea)
  // and a phase (this scoped iteration). Idempotent across resume; purely
  // an index over runs/, never rewrites run artifacts or ROADMAP phases.
  try {
    const mvpHead = Array.isArray(productSpec?.mvp) && productSpec!.mvp.length > 0 ? productSpec!.mvp[0] : "";
    await ensureRunScoped(
      ctx.flowDir,
      {
        runId: ctx.runId,
        milestoneTitle: clampTitle(ctx.idea, 60),
        milestoneGoal: (productSpec?.architecture ?? "").slice(0, 200),
        phaseTitle: clampTitle(mvpHead || ctx.idea, 50),
        phaseGoal: (productSpec?.persona ?? "").slice(0, 200),
      },
      new Date().toISOString(),
    );
  } catch {
    /* non-critical — hierarchy is an index; failure must not block scoping */
  }

  // P8 - derive tasks.json from the spec (canonical machine-readable
  // surface for downstream /execute consumption). MVP items get
  // sprint=1, phase2 gets sprint=2. Re-deriving the same spec is
  // idempotent — ids are hash-stable across runs.
  try {
    const tasks = deriveTasksFromSpec(productSpec!);
    await writeTasks(ctx.flowDir, ctx.runId, tasks);
  } catch {
    /* non-critical */
  }
}
