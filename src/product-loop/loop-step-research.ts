/**
 * The `research` stage of runLoopDriver: open the phase and its resume digest,
 * add the project context, then panel -> BB context -> debate -> record, close
 * the phase, and pass the undebated-criteria gate (halt, or narrow the spec)
 * before scoping may start.
 */
import { phaseStart } from "../council/phase-events.js";
import type { DebateState } from "../council/types.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { renderResumeDigest } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { formatProjectContextForPrompt } from "./discovery-context-format.js";
import { readProjectContext } from "./discovery-persistence.js";
import { type LoopDriverEnv, type LoopDriverState, logLoopEvent, type StepOutcome } from "./loop-driver-env.js";
import { injectBBContext } from "./loop-research-context.js";
import { runResearchDebate } from "./loop-research-debate.js";
import { selectResearchPanel } from "./loop-research-panel.js";
import { recordResearchOutcome } from "./loop-research-record.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import type { RepoAudit } from "./repo-audit.js";
import { enforceUndebatedCriteriaGate, undebatedHaltDetail } from "./undebated-criteria-gate.js";

export async function* runResearchStep(
  env: LoopDriverEnv,
  st: LoopDriverState,
  audit: RepoAudit | undefined,
): AsyncGenerator<StreamChunk, StepOutcome<{ debateState: DebateState; resolvedDebateSummary: string }>, unknown> {
  const { ctx, runDir } = env;
  const clarifiedSpec = st.clarifiedSpec;
  if (!clarifiedSpec) {
    return {
      kind: "end",
      result: { runId: ctx.runId, stage: "error", success: false, reason: "missing_spec_for_research" },
    };
  }

  const researchPhaseStartMs = Date.now();
  yield phaseStart({
    phaseId: "loop:research",
    kind: "research",
    label: "Research & Debate",
  });
  const phaseMarker_research = await recordPhaseStart({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    phase: "research",
    sessionId: ctx.sessionId,
  });

  const stateMap = (await readArtifact(runDir, "state.md")) ?? { preamble: "", sections: new Map() };
  stateMap.sections.set(
    "Resume Digest",
    renderResumeDigest({
      stage: "research",
      lastCompleted: "gather",
      nextAction: "Run / resume the multi-expert council debate",
      updatedAt: new Date().toISOString(),
    }),
  );
  await writeArtifact(runDir, "state.md", stateMap);

  // inside research phase, before building councilTopic:
  const projectCtx = await readProjectContext(ctx.flowDir, ctx.runId);
  if (projectCtx) {
    st.conversationContext += `\n\nProject Context:\n${formatProjectContextForPrompt(projectCtx)}`;
  }

  const { participants, researchWebConfidence } = await selectResearchPanel(env, st);

  await injectBBContext(env, st);

  const { debateState, resolvedDebateSummary } = yield* runResearchDebate(env, st, {
    clarifiedSpec,
    participants,
    audit,
    researchPhaseStartMs,
  });

  yield* recordResearchOutcome(env, { debateState, resolvedDebateSummary, researchWebConfidence });

  const researchWarn = await recordPhaseEnd({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    marker: phaseMarker_research,
  });
  if (researchWarn) {
    yield { type: "content", content: `\n> [spend] ${researchWarn}\n` } as StreamChunk;
  }

  // F8 — the undebated-criteria gate. THIS is the transition that ran 23
  // seconds after the leader's closing verdict in run `mttwpmu8ee5b`
  // (council_message 09:54:12 → phase_start{"phase":"scoping"} 09:54:35),
  // carrying a criterion the leader had said in plain words nobody had
  // discussed ("chưa có thảo luận nào về đóng gói NuGet") straight into
  // sprint planning. Nothing may reach `state = "scoping"` without passing
  // through here first. See src/product-loop/undebated-criteria-gate.ts for
  // why an all-null stance row is the council's own record of silence and
  // why the unattended default is to stop.
  //
  // F8b — this is no longer the ONLY gated transition, and the call also
  // PERSISTS `finalStanceRows` against the run. A `/ideal resume` never
  // reaches this case (measured: sprint stages with zero phase_start rows),
  // so `runResume` consults the same gate off the same record before it
  // enters sprint work. Passing the rows here is what puts them on disk.
  const gate = yield* enforceUndebatedCriteriaGate({
    runDir,
    respondToQuestion: ctx.respondToQuestion,
    stanceRows: debateState.finalStanceRows,
    audit: (data) =>
      logLoopEvent(ctx, "undebated_criteria_gate", {
        phase: "research",
        // `?? []` on purpose: the type says required, but specs
        // reconstructed from an older debate-inputs.json have arrived
        // without it, and the gate must never crash the FSM.
        pinnedTotal: (clarifiedSpec?.successCriteria ?? []).length,
        ...data,
      }),
  });
  if (!gate.proceed) {
    return {
      kind: "end",
      result: {
        runId: ctx.runId,
        stage: "halted",
        success: false,
        reason: "undebated_criteria",
        detail: undebatedHaltDetail(gate.undebated),
      },
    };
  }
  if (gate.action === "narrow") {
    // Drop the undebated criteria from the spec the scoping synthesis
    // reads (`JSON.stringify(clarifiedSpec)` in loop-scoping-synthesis.ts), so the roadmap
    // cannot be built around a goal nobody examined. Replaced, not
    // mutated — the persisted debate-inputs.json keeps the original.
    const dropped = new Set(gate.undebated.map((u) => u.index));
    st.clarifiedSpec = {
      ...clarifiedSpec,
      successCriteria: (clarifiedSpec.successCriteria ?? []).filter((_, i) => !dropped.has(i)),
    };
  }

  return { kind: "next", debateState, resolvedDebateSummary };
}
