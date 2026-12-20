import * as path from "node:path";
import { deleteDebateInputs, readDebateCheckpoint, readDebateInputs } from "../council/debate-checkpoint.js";
import { buildCouncilCandidatePool, resolveLeaderModelDetailed, resolveParticipants } from "../council/leader.js";
import { enforceMemberTierPolicy, pinnedMemberModels } from "../council/panel-select.js";
import { phaseDone, phaseError, phaseStart } from "../council/phase-events.js";
import { extractJsonObject } from "../council/planner.js";
import { runPreflight } from "../council/preflight.js";
import type { CouncilLLM, DebateState } from "../council/types.js";
import { fireAndForgetWorkflowEvent } from "../ee/workflow-event.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { ensureRunScoped } from "../flow/hierarchy.js";
import { renderResumeDigest, writeResearchDoc, writeSpecLayoutCheck } from "../flow/run-artifacts.js";
import { DEFAULT_TOKEN_BUDGET, truncateToBudget } from "../pil/budget.js";
import type { StreamChunk } from "../types/index.js";
import { isCouncilMultiProviderPreferred } from "../utils/settings.js";
import { extractAssumptionsFromDebate, mergeAssumptions, renderLedgerSummary } from "./assumption-ledger.js";
import { formatProjectContextForPrompt } from "./discovery-context-format.js";
import { readProjectContext } from "./discovery-persistence.js";
import { formatLayoutConvention, type LayoutConvention, scanLayoutConvention } from "./layout-convention.js";
import { buildAssumptionsCard, buildReadyToSprintCard, buildResearchSummaryCard } from "./loop-driver-cards.js";
import { createLoopDriverState, type LoopDriverEnv, logLoopEvent } from "./loop-driver-env.js";
import { injectBBContext } from "./loop-research-context.js";
import { runResearchDebate } from "./loop-research-debate.js";
import { selectResearchPanel } from "./loop-research-panel.js";
import { runDiscoverStep } from "./loop-step-discover.js";
import { runGatherStep } from "./loop-step-gather.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import type { RepoAudit } from "./repo-audit.js";
import { checkSpecLayout } from "./spec-layout-check.js";
import { deriveTasksFromSpec, writeTasks } from "./typed-artifacts.js";
import type { DriverContext, DriverResult, ProductSpec, Stage } from "./types.js";
import { enforceUndebatedCriteriaGate, undebatedHaltDetail } from "./undebated-criteria-gate.js";

/**
 * Parse the scoping-synthesis completion into a ProductSpec.
 *
 * Uses the SAME string/escape-aware scanner the council synthesizer already
 * relies on (`extractJsonObject`, src/council/planner.ts) instead of a greedy
 * `/\{[\s\S]*\}/` match. Two things the regex could not do:
 *
 *  - It cannot tell "the model ignored the format" from "the completion was CUT
 *    OFF at the provider's output ceiling" — opposite failures needing opposite
 *    retries (ask for LESS vs ask again).
 *  - On a truncated object it still matches first-`{`..last-`}` and hands
 *    JSON.parse a fragment, which throws.
 *
 * Measured on run `mtmrm9c667d4` (interaction_logs 2026-09-04T09:55:29.507Z):
 * `step-3.5-flash` returned exactly 4096 output tokens — its ceiling — and the
 * object was cut mid-string, so `JSON.parse` threw `Unterminated string` and
 * the whole /ideal run ended there.
 */
function parseProductSpec(raw: string): { spec: ProductSpec | null; truncated: boolean; error: string | null } {
  const { json, truncated } = extractJsonObject(raw);
  if (!json) {
    return {
      spec: null,
      truncated,
      error: truncated
        ? "JSON object was cut off before it closed (provider output ceiling)"
        : "completion contained no JSON object",
    };
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { spec: null, truncated, error: "parsed JSON was not an object" };
    }
    return { spec: parsed as ProductSpec, truncated: false, error: null };
  } catch (err) {
    return { spec: null, truncated, error: err instanceof Error ? err.message : String(err) };
  }
}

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
        const clarifiedSpec = st.clarifiedSpec;
        if (!clarifiedSpec) {
          return { runId: ctx.runId, stage: "error", success: false, reason: "missing_spec_for_research" };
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

        const debate = yield* runResearchDebate(env, st, { clarifiedSpec, participants, audit, researchPhaseStartMs });
        debateState = debate.debateState;
        resolvedDebateSummary = debate.resolvedDebateSummary;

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
            runId: ctx.runId,
            stage: "halted",
            success: false,
            reason: "undebated_criteria",
            detail: undebatedHaltDetail(gate.undebated),
          };
        }
        if (gate.action === "narrow") {
          // Drop the undebated criteria from the spec the scoping synthesis
          // reads (`JSON.stringify(clarifiedSpec)` below), so the roadmap
          // cannot be built around a goal nobody examined. Replaced, not
          // mutated — the persisted debate-inputs.json keeps the original.
          const dropped = new Set(gate.undebated.map((u) => u.index));
          st.clarifiedSpec = {
            ...clarifiedSpec,
            successCriteria: (clarifiedSpec.successCriteria ?? []).filter((_, i) => !dropped.has(i)),
          };
        }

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

        // S7 — ground the spec in the repo's OWN observed layout, the same
        // evidence sprint-runner.ts already gives the per-sprint planner
        // (scanLayoutConvention, ~sprint-runner.ts:1677). Prompt text alone
        // is not enough by itself (see spec-layout-check.ts for the
        // deterministic post-check below), but the spec was being synthesized
        // BLIND to this evidence at all — on a .NET repo whose real convention
        // is `src/src/<Name>` + `src/tests/<Name>.Tests`, a spec proposing
        // `src/<Name>` matches neither observed root.
        // ADDITION ONLY, and only when a convention was actually observed:
        // when `layoutConvention` is null the block below is "" and
        // `synthesisPrompt` is byte-identical to before this change (pinned
        // by scoping-layout-convention.test.ts).
        let layoutConvention: LayoutConvention | null = null;
        try {
          layoutConvention = await scanLayoutConvention(ctx.cwd);
        } catch (err) {
          console.error(
            `[loop-driver] layout-convention scan failed for "${ctx.cwd}": ${err instanceof Error ? err.message : String(err)}`,
            err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
          );
        }
        const layoutConventionBlock = layoutConvention
          ? `${truncateToBudget(formatLayoutConvention(layoutConvention), DEFAULT_TOKEN_BUDGET)}\nfolderStructure MUST follow this observed convention, not an invented path. If a solution/workspace index is listed above, a new project MUST be registered in it.`
          : "";

        // Synthesize ProductSpec
        const synthesisPrompt = `Synthesize a ProductSpec JSON based on the following:
Idea: ${ctx.idea}
Clarified Spec: ${JSON.stringify(clarifiedSpec)}
Debate Summary: ${resolvedDebateSummary || debateState.runningSummary}
Research Findings: ${debateState.researchFindings ?? "N/A"}
${layoutConventionBlock}
Output ONLY a JSON object matching this interface:
interface ProductSpec {
  idea: string;
  persona: string;
  mvp: string[];
  phase2: string[];
  architecture: string;
  ioContract: string;
  folderStructure: string;
  sprintEstimate: number;
  costEstimate: number;
}
`;
        // The scoping phase's only LLM call. Wrapped so a provider hang/
        // timeout leaves a council_error audit row instead of swallowing the
        // session into silence (the failure mode session 8a35be hit).
        let rawSpec: string;
        try {
          rawSpec = await ctx.llm.generate(
            leaderModelId,
            "You are a Product Owner synthesizing a technical specification.",
            synthesisPrompt,
          );
          yield {
            type: "council_status",
            councilStatus: {
              statusId: `scoping-${ctx.runId}`,
              state: "done",
              phase: "synthesis",
              label: "Spec synthesized",
              elapsedMs: Date.now() - scopingPhaseStartMs,
            },
          } as StreamChunk;
        } catch (err) {
          yield {
            type: "council_status",
            councilStatus: {
              statusId: `scoping-${ctx.runId}`,
              state: "error",
              phase: "synthesis",
              label: "Spec synthesis failed",
              elapsedMs: Date.now() - scopingPhaseStartMs,
              errorMessage: err instanceof Error ? err.message : String(err),
            },
          } as StreamChunk;
          logLoopEvent(ctx, "council_error", {
            phase: "scoping",
            stage: "synthesis-llm",
            error: err instanceof Error ? err.message : String(err),
            elapsedMs: Date.now() - scopingPhaseStartMs,
          });
          throw err;
        }
        let parsedSpec = parseProductSpec(rawSpec);
        if (!parsedSpec.spec) {
          // Attempt 1 did not parse. Mirror the recovery the council
          // synthesizer already proved out (src/council/planner.ts:96-155):
          // announce it, then retry ONCE asking for a SMALLER object. Repeating
          // the same oversized request cannot fix a completion that was cut off
          // at the provider's output ceiling — it truncates identically.
          logLoopEvent(ctx, "council_error", {
            phase: "scoping",
            stage: "synthesis-parse",
            attempt: 1,
            truncated: parsedSpec.truncated,
            error: parsedSpec.error ?? "unparseable",
            rawSpecExcerpt: rawSpec.slice(0, 800),
            severity: "warn",
          });
          yield {
            type: "content",
            content: `\n> Spec synthesis attempt 1 did not parse (${
              parsedSpec.truncated ? "output cut off at the provider's ceiling" : "no parseable JSON object"
            }). Retrying once with a compact prompt…\n`,
          } as StreamChunk;
          const retrySystem =
            "You are a Product Owner synthesizing a technical specification.\n\n" +
            "## Retry directive\n" +
            "Your previous attempt did not parse. Emit ONLY the JSON object — no preamble, no code fence, " +
            "no commentary after it — and keep it SMALL: every string at most 200 characters, `mvp` and " +
            "`phase2` at most 3 entries each. Completing the JSON object matters more than covering every point.";
          try {
            const retryRaw = await ctx.llm.generate(leaderModelId, retrySystem, synthesisPrompt);
            rawSpec = retryRaw;
            parsedSpec = parseProductSpec(retryRaw);
          } catch (err) {
            // Retry itself failed (provider error/abort). Keep attempt 1's
            // parse verdict and fall through to the announced bail below.
            logLoopEvent(ctx, "council_error", {
              phase: "scoping",
              stage: "synthesis-retry-llm",
              error: err instanceof Error ? err.message : String(err),
              elapsedMs: Date.now() - scopingPhaseStartMs,
            });
          }
        }

        if (!parsedSpec.spec) {
          const detail = `Spec synthesis produced no parseable ProductSpec after 2 attempts (${
            parsedSpec.error ?? "unparseable"
          }).`;
          logLoopEvent(ctx, "council_error", {
            phase: "scoping",
            stage: "synthesis-parse",
            attempt: 2,
            truncated: parsedSpec.truncated,
            error: parsedSpec.error ?? "unparseable",
            rawSpecExcerpt: rawSpec.slice(0, 800),
          });
          // Close `loop:scoping`. Without this the phase stays `state:"active"`
          // for the rest of the process and the run's last observable signal is
          // "synthesis in progress" — indistinguishable from a hang to anything
          // driving the TUI. That is exactly what run mtmrm9c667d4 looked like:
          // a council_error row in the DB and nothing at all on the wire.
          yield phaseError({
            phaseId: "loop:scoping",
            kind: "synthesis",
            label: "Scoping & Synthesis",
            startedAt: scopingPhaseStartMs,
            errorMessage: detail,
          });
          return { runId: ctx.runId, stage: "error", success: false, reason: "failed_to_synthesize_spec", detail };
        }

        productSpec = parsedSpec.spec;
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
