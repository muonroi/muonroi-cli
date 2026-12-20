import * as path from "node:path";
import { deleteDebateInputs, readDebateCheckpoint, readDebateInputs } from "../council/debate-checkpoint.js";
import { buildCouncilCandidatePool, resolveLeaderModelDetailed, resolveParticipants } from "../council/leader.js";
import { enforceMemberTierPolicy, pinnedMemberModels } from "../council/panel-select.js";
import { phaseDone, phaseStart } from "../council/phase-events.js";
import { runPreflight } from "../council/preflight.js";
import type { CouncilLLM, DebateState } from "../council/types.js";
import { fireAndForgetWorkflowEvent } from "../ee/workflow-event.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { ensureRunScoped } from "../flow/hierarchy.js";
import { renderResumeDigest, writeSpecLayoutCheck } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { isCouncilMultiProviderPreferred } from "../utils/settings.js";
import { buildReadyToSprintCard } from "./loop-driver-cards.js";
import { createLoopDriverState, type LoopDriverEnv, logLoopEvent } from "./loop-driver-env.js";
import { synthesizeProductSpec } from "./loop-scoping-synthesis.js";
import { runDiscoverStep } from "./loop-step-discover.js";
import { runGatherStep } from "./loop-step-gather.js";
import { runResearchStep } from "./loop-step-research.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import type { RepoAudit } from "./repo-audit.js";
import { checkSpecLayout } from "./spec-layout-check.js";
import { deriveTasksFromSpec, writeTasks } from "./typed-artifacts.js";
import type { DriverContext, DriverResult, ProductSpec, Stage } from "./types.js";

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

export async function* runLoopDriver(ctx: DriverContext): AsyncGenerator<StreamChunk, DriverResult, unknown> {
  let state: Stage = "idle";
  let debateState: DebateState | undefined;
  // Resolved once the research debate completes (F9): runningSummary, or a
  // faithful fallback synthesized from participant positions when the debate
  // returned after openings without a running summary. Reused across the
  // research artifacts AND the scoping synthesis prompt so neither loses the
  // debate. Empty until the research phase runs.
  let resolvedDebateSummary = "";
  let audit: RepoAudit | undefined;
  let productSpec: ProductSpec | undefined;
  const st = createLoopDriverState();

  const runDir = path.join(ctx.flowDir, "runs", ctx.runId);

  // Resolve real model IDs from the session's provider. Without this, every
  // LLM call below would receive the literal string "leader" as a model id
  // and the provider would reject the request.
  const leaderResolution = await resolveLeaderModelDetailed(ctx.sessionModelId);
  const leaderModelId = leaderResolution.modelId;
  let councilParticipants = await resolveParticipants(ctx.sessionModelId, isCouncilMultiProviderPreferred());
  // S1d (fix round 1, I5) — /ideal's product council maps stances onto this
  // roster and calls runDebate directly, bypassing runCouncil's panel policy.
  // Apply the same member tier policy here: a flagship member needs a
  // roleModels pin; the decision is recorded on the council audit trail
  // (interaction_logs `council_panel_tier` + the `council_summary` row).
  if (councilParticipants.length >= 2) {
    try {
      const applied = enforceMemberTierPolicy(
        councilParticipants,
        await buildCouncilCandidatePool(councilParticipants),
        { pinned: pinnedMemberModels(), source: "default_roster" },
      );
      councilParticipants = applied.roster;
      st.panelTierPolicy = applied.decision;
      if (applied.decision) logLoopEvent(ctx, "council_panel_tier", { phase: "setup", ...applied.decision });
    } catch (err) {
      // The policy is a cost guard, not a gate: keep the resolved roster.
      console.error(
        `[loop-driver] member tier policy failed, keeping the resolved roster: ${err instanceof Error ? err.message : String(err)}`,
        { leaderModelId },
      );
    }
  }

  // C-v2 cross-session resume — a persisted debate checkpoint means the council
  // debate was interrupted in a PRIOR session (the process died mid-round; the
  // in-process C-v1 retry only covers same-session throws). Skip the already-
  // completed + persisted discovery + interview and jump straight to the
  // research/debate stage with the restored gather outputs; the `research` case
  // reads the checkpoint and resumes the debate from its last completed round.
  const priorCheckpoint = await readDebateCheckpoint(runDir);
  if (priorCheckpoint) {
    const inputs = await readDebateInputs(runDir);
    if (inputs) {
      st.clarifiedSpec = inputs.clarifiedSpec;
      st.conversationContext = inputs.conversationContext;
      state = "research";
      yield {
        type: "content",
        content: `\n> Resuming an interrupted council debate (round ${priorCheckpoint.roundCount + 1}) — skipping discovery + interview.\n`,
      };
    } else {
      console.error(
        `[loop-driver] debate checkpoint present but debate-inputs.json missing (run ${ctx.runId}); running the council FSM fresh.`,
      );
    }
  }

  const env: LoopDriverEnv = { ctx, runDir, leaderModelId, councilParticipants };
  while (true) {
    switch (state) {
      case "idle": {
        state = "discover";
        break;
      }

      case "discover": {
        const o = yield* runDiscoverStep(env, st);
        audit = o.audit;
        state = "gather";
        break;
      }

      case "gather": {
        const o = yield* runGatherStep(env, st);
        if (o.kind === "end") return o.result;
        state = "research";
        break;
      }

      case "research": {
        const o = yield* runResearchStep(env, st, audit);
        if (o.kind === "end") return o.result;
        debateState = o.debateState;
        resolvedDebateSummary = o.resolvedDebateSummary;
        state = "scoping";
        break;
      }

      case "scoping": {
        const clarifiedSpec = st.clarifiedSpec;
        if (!clarifiedSpec || !debateState) {
          return { runId: ctx.runId, stage: "error", success: false, reason: "missing_state_for_scoping" };
        }

        const scopingPhaseStartMs = Date.now();
        // Mark phase entry in interaction_logs so a hung synthesis is
        // detectable from outside the process (session 8a35be9891bd hit this
        // exact silent stall — DB had council_summary but no row for the
        // next 25+ minutes while the synthesis llm.generate call hung).
        logLoopEvent(ctx, "phase_start", { phase: "scoping" });

        yield phaseStart({
          phaseId: "loop:scoping",
          kind: "synthesis",
          label: "Scoping & Synthesis",
        });
        const phaseMarker_scoping = await recordPhaseStart({
          flowDir: ctx.flowDir,
          runId: ctx.runId,
          phase: "scoping",
          sessionId: ctx.sessionId,
        });

        const stateMap = (await readArtifact(runDir, "state.md")) ?? { preamble: "", sections: new Map() };
        stateMap.sections.set(
          "Resume Digest",
          renderResumeDigest({
            stage: "scoping",
            lastCompleted: "research",
            nextAction: "Synthesize the ProductSpec and confirm the roadmap at the preflight gate",
            updatedAt: new Date().toISOString(),
          }),
        );
        await writeArtifact(runDir, "state.md", stateMap);

        // Visible progress indicator — without this the TUI sits silent for
        // 30-60s while ctx.llm.generate runs the synthesis call. Users read
        // that as "đơ". The status chunk renders in CouncilStatusList; the
        // tick interval keeps a heartbeat going until the call returns.
        yield {
          type: "council_status",
          councilStatus: {
            statusId: `scoping-${ctx.runId}`,
            state: "start",
            phase: "synthesis",
            label: "Synthesizing product spec",
            detail: "Drafting roadmap from clarified spec + debate summary…",
          },
        } as StreamChunk;

        const synth = yield* synthesizeProductSpec(env, {
          clarifiedSpec,
          debateState,
          resolvedDebateSummary,
          scopingPhaseStartMs,
        });
        if (synth.kind === "end") return synth.result;
        const { layoutConvention } = synth;
        productSpec = synth.spec;
        productSpec.createdAt = new Date();

        // S7 — deterministic post-check on the EMITTED spec. Prompt text
        // alone already failed on this exact bug class (see spec-layout-
        // check.ts), so validate the model's actual
        // `folderStructure` against the same `layoutConvention` used to build
        // the prompt above, rather than trusting the model followed it.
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

        // runPreflight — show resolved participants on the brief card. These
        // strings are display-only (no LLM call), but using real model ids
        // gives the user useful context.
        const preflightParticipants =
          councilParticipants.length > 0
            ? councilParticipants.map((p) => ({ role: p.role as string, model: p.model }))
            : [{ role: "leader", model: leaderModelId }];
        const preflightGen = runPreflight(
          clarifiedSpec,
          preflightParticipants,
          !!debateState.researchFindings,
          ctx.respondToPreflight,
        );

        let approved = false;
        while (true) {
          const { value, done } = await preflightGen.next();
          if (done) {
            approved = value as boolean;
            break;
          }
          yield value as StreamChunk;
        }

        // Symmetry with the bail above: `loop:scoping` must reach a terminal
        // state on EVERY exit, approved or rejected, or the phase list keeps
        // showing an active synthesis after the run has moved on.
        yield phaseDone({
          phaseId: "loop:scoping",
          kind: "synthesis",
          label: "Scoping & Synthesis",
          startedAt: scopingPhaseStartMs,
        });

        const scopingWarn = await recordPhaseEnd({
          flowDir: ctx.flowDir,
          runId: ctx.runId,
          marker: phaseMarker_scoping,
        });
        if (scopingWarn) {
          yield { type: "content", content: `\n> [spend] ${scopingWarn}\n` } as StreamChunk;
        }

        if (approved) {
          state = "approved";
        } else {
          state = "halted";
          return { runId: ctx.runId, stage: "halted", success: false, reason: "user_rejected_spec" };
        }
        break;
      }

      case "approved": {
        if (productSpec) {
          yield {
            type: "council_info_card",
            councilInfoCard: buildReadyToSprintCard(productSpec),
          } as StreamChunk;
        } else {
          yield { type: "content", content: "Ready to sprint!" } as StreamChunk;
        }
        return { runId: ctx.runId, stage: "approved", success: true };
      }

      default:
        return { runId: ctx.runId, stage: "error", success: false, reason: "unknown_state" };
    }
  }
}

export { withPriorConversation } from "./loop-step-discover.js";
export type { DriverContext, DriverResult, Stage };
