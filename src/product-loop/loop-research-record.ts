/**
 * What runLoopDriver keeps of the research debate: the research summary card,
 * delegations.md, research.md (+ the council-debate workflow event) and the
 * assumptions extracted into the run's ledger.
 */
import type { DebateState } from "../council/types.js";
import { fireAndForgetWorkflowEvent } from "../ee/workflow-event.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { writeResearchDoc } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { extractAssumptionsFromDebate, mergeAssumptions, renderLedgerSummary } from "./assumption-ledger.js";
import { buildAssumptionsCard, buildResearchSummaryCard } from "./loop-driver-cards.js";
import { type LoopDriverEnv, logLoopEvent } from "./loop-driver-env.js";
import type { selectResearchPanel } from "./loop-research-panel.js";

export async function* recordResearchOutcome(
  env: LoopDriverEnv,
  args: {
    debateState: DebateState;
    resolvedDebateSummary: string;
    researchWebConfidence: Awaited<ReturnType<typeof selectResearchPanel>>["researchWebConfidence"];
  },
): AsyncGenerator<StreamChunk, void, unknown> {
  const { ctx, runDir, leaderModelId } = env;
  const { debateState, resolvedDebateSummary, researchWebConfidence } = args;
  const summaryText = resolvedDebateSummary || "(debate produced no summary — using empty research findings)";
  yield {
    type: "council_info_card",
    councilInfoCard: buildResearchSummaryCard(summaryText, debateState?.researchFindings),
  } as StreamChunk;

  // Append research summary to delegations.md (kept for back-compat: the
  // EE transcript extractor + legacy readers still read these sections).
  // A debate that returns after openings (leader routes straight to the
  // preflight gate) leaves runningSummary empty — synthesize a faithful
  // fallback from the participants' positions so the canonical research
  // artifacts never silently drop the whole debate.
  const delegationsMap = (await readArtifact(runDir, "delegations.md")) ?? { preamble: "", sections: new Map() };
  delegationsMap.sections.set("Research Summary", resolvedDebateSummary);
  if (debateState.researchFindings) {
    delegationsMap.sections.set("Research Findings", debateState.researchFindings);
  }
  await writeArtifact(runDir, "delegations.md", delegationsMap);

  // Part A — promote the debate output to a first-class research.md. This
  // is the canonical, reviewable surface (`/ideal review`) and the home
  // for the EE recall seed once per-turn grounding lands (deferred).
  try {
    await writeResearchDoc(ctx.flowDir, ctx.runId, {
      summary: resolvedDebateSummary,
      findings: debateState.researchFindings ?? undefined,
      webResearch: researchWebConfidence,
    });
    // Part C — persist the debate as a workflow_debate experience so a
    // future run on a similar topic can seed its stances with what this
    // council concluded (gate-on-outcome: fired after the debate produced
    // a summary, not per-turn — Kill #4/#5).
    fireAndForgetWorkflowEvent({
      kind: "council-debate",
      phaseRef: `runs/${ctx.runId}#research`,
      sessionId: ctx.sessionId ?? ctx.runId,
      text: (debateState.runningSummary ?? "").slice(0, 2000) || `debate on: ${ctx.idea.slice(0, 200)}`,
      payload: { topic: ctx.idea.slice(0, 200), roundCount: debateState.roundCount ?? 0 },
    });
  } catch {
    /* non-critical — research.md is a review surface, never blocks the FSM */
  }

  // P6 - extract assumptions from the research debate so foundational
  // claims (perf budgets, SDK contracts, etc.) become trackable across
  // sprints rather than buried in stance prose. Silent skip on
  // extraction failure: sprint-feedback can still populate the ledger
  // retroactively, and the done-gate only blocks when high-confidence
  // assumptions remain unverified — never on absence.
  try {
    const extracted = await extractAssumptionsFromDebate({
      debateState,
      leaderModelId,
      llm: ctx.llm,
      phase: "research",
    });
    if (extracted.length > 0) {
      const ledger = await mergeAssumptions(ctx.flowDir, ctx.runId, extracted);
      yield {
        type: "council_info_card",
        councilInfoCard: buildAssumptionsCard(extracted.length, renderLedgerSummary(ledger)),
      } as StreamChunk;
    }
  } catch (err) {
    logLoopEvent(ctx, "council_error", {
      phase: "research",
      stage: "assumption-extract",
      error: err instanceof Error ? err.message : String(err),
      severity: "warn",
    });
    /* non-critical */
  }
}
