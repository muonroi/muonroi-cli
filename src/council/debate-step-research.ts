/**
 * runDebate's research step.
 *
 * One job: decide whether the debate researches before the openings (reusing the
 * leader's upstream decision when there is one), run that research on a
 * web-capable model when one is reachable, and return the context every speaker
 * argues from. Skipped on resume and for external topics.
 */
import type { StreamChunk } from "../types/index.js";
import { pickResearchWebModel, RESEARCH_FAILED_MARKER, researchWithFallback } from "./debate-calls.js";
import { evaluateResearchNeed } from "./debate-eval.js";
import type { DebateEnv, DebateRunState } from "./debate-run-state.js";
import { councilStreamLivenessReader, tracedAsync } from "./llm.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import { decideInternetFirst } from "./research-mode.js";

/** Returns the debate context: `conversationContext`, plus the research findings when research produced any. */
export async function* runResearchStep(
  env: DebateEnv,
  state: DebateRunState,
): AsyncGenerator<StreamChunk, string, unknown> {
  const {
    spec,
    config,
    llm,
    leaderModelId,
    participants,
    conversationContext,
    signal,
    resumed,
    fallbackPool,
    researchSkipOverride,
    leaderNeedsResearch,
    repoIsEmpty,
    externalTopic,
    costAware,
    isolatedTask,
  } = env;
  // ── Leader decides: research needed? (skipped if user overrode upstream) ──
  // Reuse the leader's upstream research decision (computed once in runCouncil)
  // when available; only run the classifier here for direct callers that did not
  // pre-compute it. Avoids a duplicate leader-tier LLM call per council run.
  // On resume the research phase already ran — never re-run it.
  const needsResearch = resumed
    ? false
    : externalTopic
      ? false
      : researchSkipOverride
        ? false
        : (leaderNeedsResearch ??
          (yield* evaluateResearchNeed(spec, leaderModelId, conversationContext, llm, costAware, config.onDegraded)));

  if (researchSkipOverride) {
    yield {
      type: "content",
      content: `\n> Research skipped by user override.\n`,
    };
  }

  if (needsResearch) {
    const p0Start = Date.now();
    const researchCandidate = participants.find((c) => c.role === "research") ?? participants[0];
    // Owner's Part E rule — route THIS research call to a reachable, non-blocked
    // native-web model when one exists; fall back to Tavily; warn once when
    // neither is reachable. `researchCandidate` (a live reference into
    // `participants`) is intentionally left untouched: the swap applies to the
    // research call only, not to the stance's model for the rest of the debate.
    const { model: researchModel, webTier } = await pickResearchWebModel(researchCandidate.model, fallbackPool, llm);
    if (webTier === "none" && !state.researchWebWarned) {
      state.researchWebWarned = true;
      yield {
        type: "content",
        content:
          `\n> ⚠ Council research: no web-research-native model is reachable and no Tavily key is configured. ` +
          `Researching from the codebase + model knowledge only — no live web findings. ` +
          `Configure a native-web model or a Tavily API key for grounded web research.\n`,
      } as StreamChunk;
    }
    // Resolved HERE, not upstream: webTier is the blocklist-aware answer to
    // "can we actually research the web on this call?", and repoIsEmpty is the
    // hint about whether anything local exists to prefer.
    const internetFirst = decideInternetFirst({ webCapable: webTier !== "none", repoIsEmpty });
    yield phaseStart({
      phaseId: "phase:research",
      kind: "research",
      label: internetFirst ? "Research (internet-first)" : "Research",
      detail: `via ${researchModel}`,
    });

    const researchTraces: string[] = [];
    const researchStartedAt = Date.now();
    state.researchFindings = yield* tracedAsync(
      () =>
        researchWithFallback(
          llm,
          researchModel,
          spec.problemStatement,
          conversationContext,
          signal,
          (t) => researchTraces.push(t),
          { internetFirst },
          fallbackPool,
          isolatedTask,
        ),
      {
        phase: "research",
        label: internetFirst ? "Researching (internet-first)" : "Researching codebase",
        detail: spec.problemStatement.slice(0, 80),
        role: "research",
        // Research is a single long generateText (up to ~10 min / 15 tool steps)
        // with a quiet main stream — the phase most easily misread as hung, and
        // the one whose cost the per-round numbers could not account for.
        liveness: councilStreamLivenessReader(),
      },
    );
    // CQ-22: emit research tool traces as council_status
    for (const trace of researchTraces) {
      yield { type: "council_status" as const, content: trace };
    }
    yield phaseDone({
      phaseId: "phase:research",
      kind: "research",
      label: "Research",
      startedAt: p0Start,
      detail: `via ${researchModel}`,
    });
    // A failed research call returns a "[Research failed: …]" placeholder once
    // both primary and fallback providers are exhausted. It is a truthy string,
    // so injecting it verbatim (below) would plant a fake "Research Findings"
    // block into every opening/round prompt. Detect it and show a clean status
    // note instead of the raw placeholder.
    const researchFailed = !!state.researchFindings && state.researchFindings.includes(RESEARCH_FAILED_MARKER);
    yield {
      type: "council_message" as const,
      councilMessage: {
        kind: "research" as const,
        speaker: { role: researchCandidate.role, model: researchModel },
        text: researchFailed
          ? "⚠ Research unavailable — both providers failed. The council proceeds on the panel's own knowledge (no external findings injected)."
          : (state.researchFindings ?? ""),
        // Spans researchWithFallback including any fallback provider attempt.
        // Measured per-speaker debate turns summed to only ~3.7 min against a
        // ~507s historical `debate_complete`, so the balance is here.
        durationMs: Date.now() - researchStartedAt,
      },
    };
  }

  // Only enrich when research actually produced findings — never fold the
  // "[Research failed: …]" placeholder into the debate context.
  const enrichedContext =
    state.researchFindings && !state.researchFindings.includes(RESEARCH_FAILED_MARKER)
      ? `${conversationContext}\n\n---\n\n## Research Findings\n${state.researchFindings}`
      : conversationContext;
  return enrichedContext;
}
