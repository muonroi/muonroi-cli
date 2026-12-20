import * as path from "node:path";
import { readDebateCheckpoint, readDebateInputs } from "../council/debate-checkpoint.js";
import { buildCouncilCandidatePool, resolveLeaderModelDetailed, resolveParticipants } from "../council/leader.js";
import { enforceMemberTierPolicy, pinnedMemberModels } from "../council/panel-select.js";
import { phaseDone, phaseStart } from "../council/phase-events.js";
import { runPreflight } from "../council/preflight.js";
import type { CouncilLLM, DebateState } from "../council/types.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { renderResumeDigest } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { isCouncilMultiProviderPreferred } from "../utils/settings.js";
import { buildReadyToSprintCard } from "./loop-driver-cards.js";
import { createLoopDriverState, type LoopDriverEnv, logLoopEvent } from "./loop-driver-env.js";
import { persistProductSpec } from "./loop-scoping-persist.js";
import { synthesizeProductSpec } from "./loop-scoping-synthesis.js";
import { runDiscoverStep } from "./loop-step-discover.js";
import { runGatherStep } from "./loop-step-gather.js";
import { runResearchStep } from "./loop-step-research.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import type { RepoAudit } from "./repo-audit.js";
import type { DriverContext, DriverResult, ProductSpec, Stage } from "./types.js";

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

        await persistProductSpec(env, { productSpec, layoutConvention });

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

export { clampTitle } from "./loop-scoping-persist.js";
export { withPriorConversation } from "./loop-step-discover.js";
export type { DriverContext, DriverResult, Stage };
