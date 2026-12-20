import { degradedPhases, hasDegradingStep } from "../council/degraded.js";
import { runCouncil } from "../council/index.js";
import { phaseDone, phaseError, phaseStart } from "../council/phase-events.js";
import type { CouncilStats } from "../council/types.js";
import { readSprintPlanArtifact, writeSprintPlanArtifact } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { isContextRailEnabled } from "../workflow/flags.js";
import { formatUnverifiedForSprintContext, readLedger } from "./assumption-ledger.js";
import { readBacklog } from "./backlog-store.js";
import { extractAcceptanceCriteria, planQualityIssues, seedCriteriaFromPlan } from "./criteria-seed.js";
import { formatProjectContextForPrompt } from "./discovery-context-format.js";
import { readProjectContext } from "./discovery-persistence.js";
import { idealTrace } from "./ideal-trace.js";
import { formatLayoutConvention, scanLayoutConvention } from "./layout-convention.js";
import { forwardNestedTurn } from "./nested-turn.js";
import { buildSprintPlanArtifact, computePlanHash } from "./sprint-plan-artifact.js";
import { persistSprintPlan, readPersistedSprintPlan, sprintPlanPath } from "./sprint-plan-support.js";
import { createProductLlm } from "./sprint-product-llm.js";
import { emitSprintStage, type SprintEnv, type SprintState } from "./sprint-state.js";
import { upsertSprint } from "./sprint-store.js";
import { readCriteriaSnapshot } from "./typed-artifacts.js";

/** The topic the sprint's planning council debates. */
async function buildCouncilTopic(env: SprintEnv): Promise<string> {
  const { sprintN, ctx, productSpec, history, carryOver, cwd } = env;
  const carryOverContext =
    history.length > 0
      ? `\nCarry-over from prior sprints:\n${history
          .map((h) => `- Sprint ${h.sprintN}: verify=${h.lastVerifyResult}, score=${h.scoreAfter.toFixed(2)}`)
          .join("\n")}\n`
      : "";

  const focusContext = carryOver?.focus ? `\nFOCUS for this sprint:\n${carryOver.focus}\n` : "";

  // P6: surface unverified assumptions so the sprint plan prioritizes
  // validation work over feature work when foundational claims remain
  // unchecked. Silent skip on ledger read failure (e.g. fresh greenfield
  // run before research has written the ledger).
  let assumptionContext = "";
  try {
    const ledger = await readLedger(ctx.flowDir, ctx.runId);
    const formatted = formatUnverifiedForSprintContext(ledger);
    if (formatted) assumptionContext = `\n${formatted}`;
  } catch {
    /* non-critical */
  }

  const projectCtx = await readProjectContext(ctx.flowDir, ctx.runId);
  const projectContextStr = projectCtx ? `\nProject Context:\n${formatProjectContextForPrompt(projectCtx)}` : "";

  // P6: Anchor council debate to persisted BacklogItems so scope doesn't drift.
  // Read backlog.json; if it exists, prepend active items for this sprint to
  // the councilTopic so the council debate cannot introduce out-of-scope features.
  let backlogAnchor = "";
  try {
    const backlog = await readBacklog(ctx.flowDir, ctx.runId);
    if (backlog) {
      const sprintKey = `sprint-${sprintN}`;
      // Active items: status "in_sprint" assigned to this sprint.
      let activeItems = backlog.items.filter(
        (item) => item.status === "in_sprint" && item.assigned_sprint === sprintKey,
      );
      // Fallback: first v1 item still in backlog status.
      if (activeItems.length === 0) {
        const firstV1 = backlog.items.find((item) => item.mvp_priority === "v1" && item.status === "backlog");
        if (firstV1) activeItems = [firstV1];
      }
      if (activeItems.length > 0) {
        backlogAnchor =
          `\n## Active Backlog Item\n${JSON.stringify(activeItems, null, 2)}\n\n` +
          `The debate MUST address these acceptance criteria. Do NOT introduce features outside this scope.\n`;
      }
    }
  } catch {
    // Non-critical — proceed without backlog anchor if read fails.
  }

  // F4b — the repo's OWN layout, stated with the counts as evidence.
  //
  // This sits deliberately next to `Folder structure:` below, which is the
  // structure the model INVENTED during scoping. On tcis-libraries that
  // invention put nine `.cs` files into `src/analyzers/`, a directory the
  // solution does not reference — nothing compiled, no test ran — while 50
  // projects under `src/src/` and 48 under `src/tests/` sat in plain sight. The
  // planner needs the observed evidence adjacent to the guess so it has
  // something to check the guess against.
  //
  // Report-only: an inconclusive layout or a failed scan contributes nothing
  // and never blocks planning. Cost is one bounded walk (measured 153ms on
  // tcis-libraries, 142 project files).
  let layoutContext = "";
  try {
    const convention = await scanLayoutConvention(cwd);
    if (convention) layoutContext = `\n${formatLayoutConvention(convention)}\n`;
  } catch (err) {
    console.error(
      `[sprint-runner] layout-convention scan failed for "${cwd}": ${(err as Error)?.message}`,
      (err as Error)?.stack?.split("\n").slice(0, 3),
    );
  }

  // S7 — a correction line when the scoping-synthesized spec's
  // folderStructure mismatched the repo's observed layout convention. The
  // check itself ran once, at CB-1 scoping (spec-layout-check.ts), against
  // the ProductSpec text; it is read back here rather than re-derived so this
  // never drifts from what scoping actually recorded. Best-effort: absence
  // (the common case — most runs never hit "mismatch") or a read failure
  // contributes nothing to the planner's context.
  let specLayoutCorrection = "";
  try {
    const { readSpecLayoutCheck } = await import("../flow/run-artifacts.js");
    const { formatSpecLayoutCorrection } = await import("./spec-layout-check.js");
    const specLayoutResult = await readSpecLayoutCheck(ctx.flowDir, ctx.runId);
    const correction = specLayoutResult ? formatSpecLayoutCorrection(specLayoutResult) : null;
    if (correction) specLayoutCorrection = `\n${correction}\n`;
  } catch (err) {
    console.error(
      `[sprint-runner] spec-layout-check read failed for run "${ctx.runId}": ${(err as Error)?.message}`,
      (err as Error)?.stack?.split("\n").slice(0, 3),
    );
  }

  const councilTopic =
    `Plan sprint ${sprintN} for product: ${productSpec.idea}\n\n` +
    `Persona: ${productSpec.persona}\n` +
    `MVP features: ${productSpec.mvp.join(", ")}\n` +
    `Architecture: ${productSpec.architecture}\n` +
    `IO contract: ${productSpec.ioContract}\n` +
    `Folder structure: ${productSpec.folderStructure}\n` +
    layoutContext +
    specLayoutCorrection +
    `${carryOverContext}${focusContext}${assumptionContext}${projectContextStr}${backlogAnchor}\n` +
    `Goal: produce concrete edits and verifications that move the criteria toward "met".`;

  return councilTopic;
}

/** What Step 3 hands the later steps. */
export interface PlanStageResult {
  planSynthesis: string;
  planQualityNote: string;
  councilTopic: string;
  productLlm: ReturnType<typeof createProductLlm>;
}

/**
 * Step 3: plan the sprint (or reuse its persisted plan), seed the phase's and the plan's
 * acceptance criteria, and build/persist the structured plan artifact (`state.planArtifact`).
 * Throws when the planning council produced no plan or a degraded one.
 */
export async function* runPlanStage(
  env: SprintEnv,
  state: SprintState,
): AsyncGenerator<StreamChunk, PlanStageResult, unknown> {
  const { sprintN, ctx, roleAssignments, carryOver, phaseScope, runDir, cwd, noopProcess } = env;
  // ── Step 3: Plan stage (council, skipClarification=true) ──────────────────
  yield { type: "content", content: `\n## Sprint ${sprintN} — Planning\n` };
  // P4-C: emit council_phase so the TUI's CouncilPhaseTimeline shows a live
  // spinner row "Sprint N — Planning" with ticking elapsed time. Without this
  // the timeline goes silent for the duration of the planning council, which
  // is how session f1cec5324716 felt "đơ" for 9+ minutes.
  const planPhaseId = `sprint-${sprintN}-planning`;
  const planStartedAt = Date.now();
  yield phaseStart({
    phaseId: planPhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Planning`,
    detail: "Council debate to draft sprint plan",
    startedAt: planStartedAt,
  });
  // 2.5a — planning stage entry
  emitSprintStage(ctx, sprintN, "planning");

  const councilTopic = await buildCouncilTopic(env);

  const productLlm = createProductLlm(ctx.llm, ctx.runId);
  const sessionModelId =
    roleAssignments.get("Architect")?.modelId ?? roleAssignments.get("PO")?.modelId ?? ctx.sessionModelId;

  // Wave 2 (2026-07-08): reuse a persisted per-sprint plan if one exists, making
  // per-sprint planning idempotent across resume/retry. Without this the
  // non-deterministic planning council re-ran on every runSprint call and emitted
  // a different design → a different target folder each time (run1 src/council/,
  // run4 src/engine/), so the impl turn re-scaffolded instead of continuing.
  const planPath = sprintPlanPath(runDir, sprintN);
  let planSynthesis = await readPersistedSprintPlan(planPath);
  // S3a: hoisted so the criteria-seeding block below can read
  // `planCouncilStats.structuredActionItems` after this if/else closes. Stays
  // undefined on the "reused persisted plan" branch — the fast path's raw
  // action-item objects only ever exist in-memory during the run that
  // produced them; a resumed sprint instead prefers a previously persisted
  // `sprints/<n>-plan.json`, see below.
  let planCouncilStats: CouncilStats | undefined;
  if (planSynthesis) {
    idealTrace("sprint.planCouncil.reused", { runId: ctx.runId, sprintN, planSynthesisLen: planSynthesis.length });
    yield {
      type: "content",
      content: `\n> [sprint-plan] Reusing persisted plan for sprint ${sprintN} (${planSynthesis.length} chars) — re-planning skipped so the same target files are continued.\n`,
    };
  } else {
    idealTrace("sprint.planCouncil.before", { runId: ctx.runId, sprintN });
    // Passed by reference: `runCouncil` mutates this to say WHY it bailed
    // (see CouncilStats.bailReason) — the generator's own return value
    // collapses every bail path AND a genuinely empty synthesis to a bare
    // `null`, which is not enough to tell "no reachable provider" apart from
    // "synthesis ran and came back empty" below.
    planCouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
    const planGen = runCouncil(
      councilTopic,
      sessionModelId,
      [],
      ctx.runId,
      productLlm,
      ctx.respondToQuestion,
      ctx.respondToPreflight,
      ctx.processMessageFn ?? noopProcess,
      {
        skipClarification: true,
        cwd,
        runDir,
        suppressInlineMeta: isContextRailEnabled(),
        councilStats: planCouncilStats,
        // The product plan + spec were already debated (CB-1) and approved at the
        // `/ideal` preflight. Re-gating and re-researching each sprint's internal
        // plan strands the loop before implementation is ever reached (the exact
        // "debate great, never implements" symptom). Auto-approve the per-sprint
        // plan and reuse CB-1 research; the post-sprint customer verdict still lets
        // the user review each sprint's OUTPUT.
        autoApprovePreflight: true,
        skipResearch: true,
        // Automated per-sprint planning: suppress the interactive post-debate menu
        // (it stranded the sprint before implementation — blocker 4/5) and skip the
        // session-scoped persistence that FK-fails on the product-run id. The plan
        // is auto-locked and control returns here for the Implementation stage.
        sprintPlanningMode: true,
      },
    );

    // Structural guarantee at the seam: this council is a SUB-STEP, so a
    // `{type:"done"}` from it is NOT this turn's terminator — forwarding one
    // tore the entire product-loop run down mid-sprint (the P0-1 wedge).
    // `runCouncil` suppresses these under `sprintPlanningMode`; forwardNestedTurn
    // keeps the invariant enforced at the boundary that actually owns it.
    const planTurn = yield* forwardNestedTurn(planGen);
    // `runCouncil` returns `null` from every early-bail path (no reachable
    // provider, user abort, no openings, cancelled intent card). Distinguish
    // that from a real (possibly empty-ish) synthesis so the bail becomes an
    // accountable sprint failure below instead of an empty plan the impl
    // stage silently builds against.
    const planBailed = planTurn.value == null;
    planSynthesis = planTurn.value ?? "";
    idealTrace("sprint.planCouncil.after", {
      runId: ctx.runId,
      sprintN,
      planSynthesisLen: planSynthesis.length,
      planBailed,
      bailReasonKind: planCouncilStats.bailReason?.kind,
    });
    if (planBailed || planSynthesis.trim().length === 0) {
      // A sprint with no plan cannot implement anything. Fail loudly: the caller
      // (sprint-drain.ts / run-hot-path.ts `catch` around the sprint) turns a throw into a
      // persisted `sprint_halt`, a manifest verdict and the TUI recovery card —
      // a terminal state the driver can see. Previously this fell through with
      // `planSynthesis === ""` and the run continued (or, with the leaked `done`,
      // vanished) with no verdict at all.
      //
      // The single blanket sentence this used to be — "council bailed before
      // synthesis — check provider reachability and API keys" — is FALSE for
      // most of these bail kinds: measured live (session 1f9f57415170, run
      // mu3ks8zwe8d5), the debate ran fine and synthesis was billed 17 times
      // before coming back empty every time, which has nothing to do with
      // provider reachability. Build the message from what `runCouncil`
      // actually recorded instead of asserting a cause it does not know.
      const bail = planCouncilStats.bailReason;
      const baseMsg = `Sprint ${sprintN} planning council produced no plan`;
      const reason = !bail
        ? `${baseMsg} (no bail detail was recorded — check logs/application-YYYY-MM-DD.jsonl for this run).`
        : bail.kind === "no-reachable-participants"
          ? `${baseMsg} — no reachable provider: ${bail.detail}`
          : bail.kind === "no-openings"
            ? `${baseMsg} — council bailed before synthesis: ${bail.detail}`
            : bail.kind === "aborted"
              ? `${baseMsg} — cancelled before synthesis: ${bail.detail}`
              : `${baseMsg} — the synthesizer ran but returned no usable output: ${bail.detail}`;
      console.error(`[sprint-runner] ${reason} (run ${ctx.runId})`);
      yield phaseError({
        phaseId: planPhaseId,
        kind: "sprint_stage",
        label: `Sprint ${sprintN} — Planning`,
        startedAt: planStartedAt,
        errorMessage: reason,
      });
      throw new Error(reason);
    }
    // F3b — a planning council whose leader control steps fell back to defaults (default
    // roster, generic stances) must not steer an autonomous sprint. Halt before the plan is
    // persisted, or a rerun would reuse it. The throw becomes a persisted `sprint_halt` and a
    // manifest verdict naming the steps — a terminal state the autopilot surfaces, never
    // progress. No spend cap: /ideal stays unlimited; this only refuses a degraded decision.
    if (hasDegradingStep(planCouncilStats.degraded)) {
      const reason = `Sprint ${sprintN} planning: council degraded (${degradedPhases(planCouncilStats.degraded).join(", ")}) — rerun required`;
      console.error(`[sprint-runner] ${reason} (run ${ctx.runId}); the degraded plan was not persisted`);
      yield phaseError({
        phaseId: planPhaseId,
        kind: "sprint_stage",
        label: `Sprint ${sprintN} — Planning`,
        startedAt: planStartedAt,
        errorMessage: reason,
      });
      throw new Error(reason);
    }
    // Persist so a resumed/retried sprint reuses this exact plan (and target folder).
    await persistSprintPlan(planPath, planSynthesis);
  }

  // Plan-fidelity fix: seed the plan's acceptance_criteria into the criteria store
  // so the done-gate scores against REAL criteria (previously readCriteria returned
  // [] → score always 0.00 → no gate on plan divergence). Idempotent + non-clobbering.
  // Also run a NON-BLOCKING plan-quality check (per-sprint plans are auto-approved
  // with no gate) and fold any issues into a corrective note for the impl prompt.
  let planQualityNote = "";
  try {
    // N4(b) — the PHASE's own successCriteria are seeded FIRST, unconditionally.
    // Measured defect (run mttwpmu8ee5b): phases.md carried 5 successCriteria
    // across P1–P4, yet iterations.md recorded TotalCriteria: 0 for both sprints
    // and gray-areas.md stayed 1 byte. Only the sprint plan's `acceptance_criteria`
    // were ever seeded, and neither sprint plan carried any (sprint-1-plan.md is a
    // truncated JSON blob, sprint-2-plan.md is three prose bullets). `phaseScope`
    // was passed in and used ONLY as a filter over an empty store, so the phase's
    // criteria never became Criterion rows and the loop could not notice it had
    // shipped against unmet criteria. The criteria ARE assessed downstream —
    // `judgeCriteriaAgainstVerify` grades every unmet row against verify + diff —
    // so seeding is the whole fix; no new assessment is invented here.
    const phaseCriteriaTexts = phaseScope?.criteria ?? [];
    const seededPhase = await seedCriteriaFromPlan(ctx.flowDir, ctx.runId, phaseCriteriaTexts, sprintN);
    if (seededPhase > 0) {
      yield {
        type: "content",
        content: `\n> [criteria] Seeded ${seededPhase} phase success criteria (the done-gate now counts them).\n`,
      };
    }
    const planCriteria = extractAcceptanceCriteria(planSynthesis ?? "");
    const seeded = await seedCriteriaFromPlan(ctx.flowDir, ctx.runId, planCriteria, sprintN);
    if (seeded > 0) {
      yield {
        type: "content",
        content: `\n> [criteria] Seeded ${seeded} acceptance criteria from the sprint plan (done-gate now scores against them).\n`,
      };
    }
    const issues = planQualityIssues(planSynthesis ?? "", seeded);
    if (issues.length > 0) {
      planQualityNote =
        `\n\n--- PLAN QUALITY WARNINGS (address these while implementing) ---\n` +
        issues.map((i) => `- ${i}`).join("\n") +
        `\nImplement to satisfy the phase goal and every acceptance criterion; do not stop at scaffolding.\n`;
      yield {
        type: "content",
        content: `\n> [plan-check] ${issues.length} plan-quality warning(s): ${issues.join("; ")}\n`,
      };
    }
  } catch {
    /* non-critical — a missing criteria seed degrades to the prior empty-criteria behavior */
  }

  // S3a — persist the sprint's structured OUTCOME + task plan as
  // `sprints/<n>-plan.json`, right here at the criteria-seeding point where
  // `planSynthesis` is finally known. S3b reads `planArtifact` (hoisted above
  // this try so it survives past it) to append the task checklist to the
  // implementation prompt and to drive the per-task plan-adherence review —
  // this block itself still only READS `planSynthesis`/`planCouncilStats`,
  // it never mutates either. Best-effort: a failure here is logged and the
  // sprint continues, and `planArtifact` simply stays null (no checklist, no
  // task-aware review — degrades to the pre-S3b behaviour for this sprint).
  try {
    // A resumed sprint prefers a plan artifact persisted by the run that
    // first planned this sprint — that copy still carries the fast path's
    // real `dependsOn` (from the in-memory side-channel), which a fresh
    // rebuild from only the persisted TEXT could not recover (the flattened
    // prose loses `depends_on`, see sprint-plan-artifact.ts). Only rebuild
    // when nothing was persisted yet, OR when what's persisted no longer
    // matches the CURRENT planSynthesis (planHash mismatch) — a stale
    // artifact from a different plan text is worse than none, since S3b will
    // drive implementation off these tasks.
    state.planArtifact = await readSprintPlanArtifact(ctx.flowDir, ctx.runId, sprintN);
    const currentPlanHash = computePlanHash(planSynthesis ?? "");
    if (state.planArtifact && state.planArtifact.planHash !== currentPlanHash) {
      logger.debug("orchestrator", "[sprint-plan] persisted plan artifact is stale — rebuilding", {
        runId: ctx.runId,
        sprintN,
        persistedHash: state.planArtifact.planHash,
        currentHash: currentPlanHash,
      });
      state.planArtifact = null;
    }
    if (!state.planArtifact) {
      // D5 — real, non-invented fallbacks for the artifact's `outcome.goal` /
      // `outcome.acceptance` when the fast-path plan text carries neither
      // (run `muauw6u93e1c`: both empty). Best-effort: a read failure here
      // just means the corresponding fallback stays undefined — the builder
      // itself never invents either field.
      let backlogFocus: string | undefined;
      try {
        const backlogForFallback = await readBacklog(ctx.flowDir, ctx.runId);
        const sprintKey = `sprint-${sprintN}`;
        const activeForFallback = backlogForFallback?.items.find(
          (item) => item.status === "in_sprint" && item.assigned_sprint === sprintKey,
        );
        if (activeForFallback) {
          backlogFocus = [activeForFallback.title, activeForFallback.description]
            .map((s) => s?.trim())
            .filter((s): s is string => !!s)
            .join(" — ");
        }
      } catch (err) {
        console.error(
          `[sprint-runner] backlog read for plan-artifact goal fallback failed for sprint ${sprintN} (run ${ctx.runId}): ${(err as Error).message}`,
        );
      }

      let criteriaFallback: string[] | undefined;
      try {
        const criteriaSnapshot = await readCriteriaSnapshot(ctx.flowDir, ctx.runId);
        const sprintRows = criteriaSnapshot.filter((c) => c.sprint === sprintN).map((c) => c.id);
        if (sprintRows.length > 0) criteriaFallback = sprintRows;
      } catch (err) {
        console.error(
          `[sprint-runner] criteria.json read for plan-artifact acceptance fallback failed for sprint ${sprintN} (run ${ctx.runId}): ${(err as Error).message}`,
        );
      }

      state.planArtifact = buildSprintPlanArtifact({
        sprintN,
        runId: ctx.runId,
        planSynthesis: planSynthesis ?? "",
        structuredActionItems: planCouncilStats?.structuredActionItems,
        sprintFocus: carryOver?.focus,
        backlogFocus,
        criteriaFallback,
      });
      await writeSprintPlanArtifact(ctx.flowDir, ctx.runId, state.planArtifact);
    }
    // Replace the S1 placeholder goal in sprint-plan.json now that the real
    // one is known. `upsertSprint` merges by field, so this never disturbs
    // status/itemIds/timestamps `markSprintStarted` already set for this
    // sprint. Never writes an invented goal.
    if (state.planArtifact.outcome.goal.trim()) {
      await upsertSprint(ctx.flowDir, ctx.runId, sprintN, { goal: state.planArtifact.outcome.goal });
    }
  } catch (err) {
    console.error(
      `[sprint-runner] sprint plan artifact build/persist failed for sprint ${sprintN} (run ${ctx.runId}): ${(err as Error).message}`,
    );
  }

  // P4-C: close the planning phase row before opening implementation.
  yield phaseDone({
    phaseId: planPhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Planning`,
    startedAt: planStartedAt,
  });

  return { planSynthesis, planQualityNote, councilTopic, productLlm };
}
