/**
 * Council steps R7-R8 — the debate.
 *
 * ONE job: run the debate with the shape the launch card settled on, thread its
 * escalation outcome into the stats, persist its transcript, and stop when the user
 * cancelled or no panelist produced an opening statement (nothing to synthesize).
 */
import { getDefaultEEClient } from "../ee/intercept.js";
import { appendSystemMessage } from "../storage/index.js";
import type { StreamChunk } from "../types/index.js";
import type { CouncilRunEnv, CouncilStepResult } from "./council-run-state.js";
import type { CouncilBrief } from "./council-step-brief.js";
import type { CouncilDebatePlanResult } from "./council-step-debate-plan.js";
import type { CouncilLaunch } from "./council-step-launch.js";
import type { CouncilPanel } from "./council-step-roster.js";
import { MAX_OPENING_ATTEMPTS, runDebate } from "./debate.js";
import { logCouncilInteraction } from "./interaction-sink.js";
import { makeStanceRecall } from "./stance-recall.js";
import type { DebateState } from "./types.js";

export async function* runDebateStep(
  env: CouncilRunEnv,
  panel: CouncilPanel,
  brief: CouncilBrief,
  debatePlanStep: CouncilDebatePlanResult,
  launch: CouncilLaunch,
  topic: string,
): AsyncGenerator<StreamChunk, CouncilStepResult<{ debateState: DebateState }>, unknown> {
  const {
    sessionId,
    respondToQuestion,
    options,
    stats,
    interactionSessionId,
    budgetGuard,
    llm,
    userAborted,
    terminalDone,
    onDegraded,
    contractLanguage,
  } = env;
  const { leaderModelId } = panel;
  const { conversationContext, projectCwd, repoIsEmpty, spec, externalTopic, experienceMode } = brief;
  const { researchSkipOverride, leaderNeedsResearch, debatePlan } = debatePlanStep;
  const { launchRounds, launchParticipants, launchCostAware } = launch;
  // ── Phase C: Dynamic Debate ─────────────────────────────────────────────────
  const debateStart = Date.now();
  const debateGen = runDebate(
    spec,
    {
      // R35 — a contract council debates and answers in one fixed language.
      ...(contractLanguage ? { debateLanguage: contractLanguage } : {}),
      topic,
      conversationContext,
      leaderModelId,
      participants: launchParticipants,
      debatePlan: { ...debatePlan, plannedRounds: launchRounds },
      signal: options?.signal,
      researchSkipOverride,
      leaderNeedsResearch,
      onDegraded,
      repoIsEmpty,
      externalTopic,
      // S1c — grounding-verify citations resolve against the project dir.
      cwd: projectCwd,
      // S1 — a "cheap run" pick at the launch card flips this on for the debate.
      costAware: launchCostAware,
      // FC3 — optional debate work stops once this council's spend passes the budget.
      budget: budgetGuard,
      runId: sessionId,
      // Sprint-2 item 3 — per-stance recall at debate opening. Only the product
      // loop wired this (loop-driver.ts); runCouncil (interactive /council,
      // agent-convened runs, and sprint-planning via sprint-runner) got no per-stance
      // seed. Gate on experienceMode to mirror the queryExperience gate above;
      // makeStanceRecall returns undefined for a null client so debate.ts's
      // `if (config.stanceRecall)` guard still holds. cwd: projectCwd is
      // slug-equivalent to loop-driver's ctx.flowDir — the server canonicalizes
      // right-to-left against repoPatterns and `.muonroi-flow` never matches, so
      // both inputs resolve to the same project slug. debate.ts prefetches this
      // behind the research phase, so its 15s ceiling is off the critical path.
      stanceRecall:
        experienceMode !== "off"
          ? makeStanceRecall(getDefaultEEClient(), { cwd: projectCwd, sourceSession: sessionId })
          : undefined,
      // #2 — isolated research bridge; when wired, runDebate runs research in a
      // budget-capped explore sub-agent instead of an in-process 15-step call.
      runIsolatedTask: options?.runIsolatedTask,
      // B4 interactive escalation — same responder the clarifier + post-debate
      // askcards use. When the debate is about to stop with pinned criteria
      // unmet, runDebate asks the user (extend / accept / rescope) instead of
      // silently synthesizing a partial outcome.
      respondToQuestion,
      // Agent-convened run — auto-accept escalation (no blocking card) since the
      // council runs autonomously mid-agent-turn with no interactive user.
      // D6 fix: also OR in `sprintPlanningMode` — every other askcard gate in
      // this file (willShowLaunchCard, the preflight autoApprove, the whole
      // post-debate branch tree) already treats sprintPlanningMode as "no
      // human is present", but this one line didn't. Both sprintPlanningMode
      // callers (`sprint-runner.ts` for sprint planning, `item-debate-runner.ts`
      // for the per-item debate) use `skipClarification: true`, so BOTH get the
      // same single degenerate pinned criterion from `buildSpecFromTopic`
      // (clarifier.ts) — `"Address the topic: <topic>"` — never zero criteria.
      // Sprint planning's debate argues that actual topic directly each round,
      // so the leader typically judges it met by round 1-2, well under the
      // round ceiling. The item debate is what actually reaches the
      // stop-with-unmet boundary: `perRoundFocus` (C2) scopes each round to
      // argue ONE selected plan item, never the whole topic, so the leader's
      // per-round evaluation of that same degenerate criterion can stay unmet
      // for the debate's entire (short, per-item-capped) round budget. That is
      // what hung an unattended `/ideal` run on the mid-debate escalation card
      // for 38h (run mu75rurpf9ec / session f52d9bfc50a2, "1 criterion still
      // unmet").
      autoAcceptEscalation: options?.suppressPreDebateCards === true || options?.sprintPlanningMode === true,
      // C5 — per-item debate scoping (see RunCouncilOptions.perRoundFocus doc).
      // Absent for every caller except item-debate-runner.ts, so this line is
      // a no-op (undefined) for every other call site.
      perRoundFocus: options?.perRoundFocus,
    },
    llm,
  );

  let debateResult: IteratorResult<StreamChunk, import("./types.js").DebateState>;
  do {
    debateResult = await debateGen.next();
    if (!debateResult.done && debateResult.value) {
      yield debateResult.value;
    }
  } while (!debateResult.done);
  const debateState = debateResult.value;
  stats.phases.push({ name: "debate", durationMs: Date.now() - debateStart });
  // D6 — thread the debate's own escalation outcome (if any) back through the
  // shared stats object, same by-reference pattern as `bailReason` /
  // `structuredActionItems` above: `runCouncil` returns only a `string | null`,
  // so a caller like item-debate-runner.ts (which reads `itemDebateCouncilStats`
  // for `stats.calls` already) has no other way to see whether the debate
  // stopped with criteria unmet and how that stop was resolved.
  if (debateState.escalation) {
    stats.escalation = debateState.escalation;
  }

  // Store debate transcript as individual message — strip failed/empty turns
  // so future context loads don't carry noise. The failure metadata still
  // exists in interaction_logs for debugging.
  if (sessionId && debateState.exchangeLogs && !userAborted()) {
    try {
      const filtered = [...debateState.exchangeLogs.values()].flat().filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        return !/:\s*\[debate failed:/i.test(trimmed);
      });
      if (filtered.length > 0) {
        appendSystemMessage(
          sessionId,
          `[Debate Transcript]\nRounds: ${debateState.roundCount}\n\n${filtered.join("\n")}`,
        );
      }
    } catch {
      /* non-critical */
    }
  }

  // Log interaction: debate complete
  logCouncilInteraction(
    interactionSessionId,
    "council",
    {
      eventSubtype: "debate_complete",
      durationMs: Date.now() - debateStart,
      data: { topic, roundCount: debateState.roundCount },
    },
    { runId: sessionId },
  );

  if (userAborted()) {
    stats.bailReason = { kind: "aborted", detail: "Council cancelled by user before synthesis." };
    yield { type: "content", content: "\n> Council cancelled by user — skipping synthesis.\n" };
    yield* terminalDone();
    return { halted: true };
  }

  // ── Hard stop: a debate with ZERO surviving positions cannot be synthesized ──
  // Session e74e820c6417 lost both openings to a transient socket teardown and
  // then synthesized anyway: `participantCount: 0`, `evidenceDensity: 0`, no
  // exchanges — and the leader happily produced a confident market evaluation
  // built from the spec alone. That output is indistinguishable from a real
  // council verdict to the reader, gets persisted into session memory as
  // `[Council Decision]`, and costs 176s of leader time to fabricate. A debate
  // with no debaters is a failed run, not a cheap one: say so and stop.
  //
  // One surviving position still synthesizes (F9) — that is a real, attributable
  // opinion, merely un-debated.
  if (debateState.active.length === 0) {
    const reasons = debateState.openingFailures ?? [];
    const detail = reasons.length > 0 ? `\n${reasons.map((r) => `  • ${r.model}: ${r.error}`).join("\n")}` : "";
    stats.bailReason = {
      kind: "no-openings",
      detail: `Every panelist failed to produce an opening statement after ${MAX_OPENING_ATTEMPTS} attempts.${detail}`,
    };
    yield {
      type: "content",
      content:
        `\n**Council aborted — no panelist produced an opening statement.**\n` +
        `Every participant failed after ${MAX_OPENING_ATTEMPTS} attempts, so there is nothing to debate ` +
        `and nothing to synthesize. Synthesizing from the brief alone would be a fabricated verdict, not a council decision.${detail}\n\n` +
        `This is usually a transient provider/network fault — re-run the council, or switch providers if it repeats.\n`,
    };
    logCouncilInteraction(
      interactionSessionId,
      "council",
      {
        eventSubtype: "aborted_no_openings",
        data: { topic, failures: reasons },
      },
      { runId: sessionId },
    );
    yield* terminalDone();
    return { halted: true };
  }
  return { halted: false, debateState };
}
