/**
 * The `scoping` stage of runLoopDriver: open the phase, its resume digest and
 * the synthesis status, synthesize and persist the ProductSpec, run the
 * preflight gate, and close the phase (approved, or halted on rejection).
 */
import { phaseDone, phaseStart } from "../council/phase-events.js";
import { runPreflight } from "../council/preflight.js";
import type { DebateState } from "../council/types.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { renderResumeDigest } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { type LoopDriverEnv, type LoopDriverState, logLoopEvent, type StepOutcome } from "./loop-driver-env.js";
import { persistProductSpec } from "./loop-scoping-persist.js";
import { synthesizeProductSpec } from "./loop-scoping-synthesis.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import type { ProductSpec } from "./types.js";

export async function* runScopingStep(
  env: LoopDriverEnv,
  st: LoopDriverState,
  debateState: DebateState | undefined,
  resolvedDebateSummary: string,
): AsyncGenerator<StreamChunk, StepOutcome<{ productSpec: ProductSpec }>, unknown> {
  const { ctx, runDir, leaderModelId, councilParticipants } = env;
  const clarifiedSpec = st.clarifiedSpec;
  if (!clarifiedSpec || !debateState) {
    return {
      kind: "end",
      result: { runId: ctx.runId, stage: "error", success: false, reason: "missing_state_for_scoping" },
    };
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
  if (synth.kind === "end") return synth;
  const { layoutConvention } = synth;
  const productSpec = synth.spec;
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

  // Symmetry with the synthesis bail (loop-scoping-synthesis.ts): `loop:scoping` must reach a terminal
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

  if (!approved) {
    return { kind: "end", result: { runId: ctx.runId, stage: "halted", success: false, reason: "user_rejected_spec" } };
  }
  return { kind: "next", productSpec };
}
