/**
 * One debate round's results.
 *
 * One job: turn a round's pair results into the transcript and the round's
 * health: per-pair failure tracking (a pair failing two rounds in a row is
 * dropped), archive entries, the rendered turns, the persisted round line, and
 * the tool-verification and provider-stress circuit breakers. Returns "stop"
 * when the circuit breaker ends the debate.
 */
import type { StreamChunk } from "../types/index.js";
import { MAX_EMPTY_WITH_TOOLS } from "./debate-budget.js";
import type { PairExchangeResult } from "./debate-round-exchange.js";
import type { DebateLoopEnv, DebateRunState, RoundContext } from "./debate-run-state.js";
import { emitCouncilTurnLength, isFailedTurn, makeExcerpt } from "./debate-transcript.js";
import { phaseDone } from "./phase-events.js";

export async function* processRoundResults(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
  pairResults: PairExchangeResult[],
): AsyncGenerator<StreamChunk, "stop" | "next", unknown> {
  const {
    turnCorrelationId,
    active,
    archive,
    toolBudget,
    announcedDisabled,
    consecutivePairFailures,
    droppedPairKeys,
  } = env;
  const { round, roundRec, pairs, roundDirective, roundPhaseId, p2Start } = ctx;
  yield { type: "content", content: `\n── Round ${round} ──\n` };
  // Track failures so the circuit breaker can fire after this round.
  let failedPairCount = 0;
  for (const pr of pairResults) {
    const pairFailed = pr.chunks.every((c) => isFailedTurn(c.text));
    if (pairFailed) {
      failedPairCount++;
      const prev = consecutivePairFailures.get(pr.key) ?? 0;
      const next = prev + 1;
      consecutivePairFailures.set(pr.key, next);
      if (next >= 2) {
        droppedPairKeys.add(pr.key);
        yield {
          type: "content",
          content: `\n> Pair \`${pr.key}\` dropped after 2 consecutive failed rounds.\n`,
        };
      }
    } else {
      consecutivePairFailures.set(pr.key, 0);
    }

    // Archive entries — only successful turns, with size-bounded excerpts.
    for (const chunk of pr.chunks) {
      const labelParts = chunk.label.match(/\[([^\]]+)\] → \[([^\]]+)\]/);
      const speakerName = labelParts?.[1] ?? "speaker";
      const partnerName = labelParts?.[2] ?? "partner";
      const failed = isFailedTurn(chunk.text);
      if (labelParts && !failed) {
        const speaker = active.find((a) => (a.stance?.name ?? a.role) === speakerName);
        if (speaker) {
          archive.push({
            round,
            role: speaker.role,
            model: speaker.model,
            stanceName: speaker.stance?.name,
            ...makeExcerpt(chunk.text),
            toolsUsed: chunk.toolCalls?.map((t) => t.toolName),
          });
        }
      }
      if (failed) {
        // Render a single muted line for failed turns. Always include the
        // failure reason so the user can distinguish "model overloaded" from
        // "prompt rejected" — opaque "turn skipped" hid real provider bugs
        // in past sessions (cd238632c2bf had ~50% skips with no explanation).
        const reason = chunk.failureReason ?? "no content produced (provider returned empty after retry)";
        yield {
          type: "content",
          content: `\n>  ⨯  **${speakerName}** → ${partnerName} _(skipped: ${reason})_\n`,
        };
      } else {
        const modelId = active.find((a) => (a.stance?.name ?? a.role) === speakerName)?.model ?? "";
        yield {
          type: "council_message" as const,
          councilMessage: {
            kind: "debate" as const,
            speaker: { role: speakerName, model: modelId },
            partner: { role: partnerName },
            round,
            text: chunk.text.trim(),
            toolCalls: chunk.toolCalls?.map((t) => ({ name: t.toolName })),
            attempts: chunk.attempts,
            durationMs: chunk.durationMs,
          },
        };
        emitCouncilTurnLength({
          role: speakerName,
          round,
          text: chunk.text,
          model: modelId,
          correlationId: turnCorrelationId,
        });
      }
      for (const trace of chunk.traces ?? []) {
        yield { type: "council_status" as const, content: trace };
      }
    }
    if (pr.error) {
      yield { type: "content", content: `[Discussion error: ${pr.error}]\n` };
    }
  }

  yield phaseDone({
    phaseId: roundPhaseId,
    kind: "round",
    label: `Discussion round ${round}`,
    startedAt: p2Start,
    detail: `${pairs.length} pair${pairs.length === 1 ? "" : "s"} exchanged`,
  });

  // Surface circuit-breaker trips so the user knows why a Flash-tier
  // stance suddenly stopped producing [CONFIRMED via …] tags.
  for (const m of toolBudget.disabled) {
    if (!announcedDisabled.has(m)) {
      announcedDisabled.add(m);
      yield {
        type: "content",
        content: `\n> Tool-verification circuit breaker tripped for \`${m}\` after ${MAX_EMPTY_WITH_TOOLS} consecutive empty completions. Subsequent turns from this model will run tool-free.\n`,
      };
    }
  }

  // ── Per-round persistence: emit [Council Round N] system message ──────────
  // Keep successful turns in full; replace failed turns with a one-line
  // stub carrying the failureReason. Stubs are tiny (well under 200 chars)
  // so they don't bloat context, but they preserve enough information that
  // a future /export or /resume can explain why a participant fell silent
  // mid-debate — opaque skip-only persistence hid real provider bugs.
  const roundSummaryText = pairResults
    .flatMap((pr) => pr.chunks)
    .map((c) => {
      if (isFailedTurn(c.text)) {
        const reason = c.failureReason ?? "no content produced";
        return `${c.label} (skipped): ${reason}`;
      }
      const toolSuffix = c.toolCalls?.length ? ` [tools: ${c.toolCalls.map((t) => t.toolName).join(", ")}]` : "";
      const retrySuffix = c.attempts && c.attempts > 1 ? " [recovered on retry]" : "";
      return `${c.label}${retrySuffix}: ${c.text}${toolSuffix}`;
    })
    .join("\n\n");
  if (roundSummaryText) {
    const roundPersistText = `[Council Round ${round}]\n${roundSummaryText}`;
    yield { type: "council_status" as const, content: roundPersistText };
  }

  // ── Circuit breaker: stop early on sustained provider failure ─────────────
  const failureRatio = pairs.length > 0 ? failedPairCount / pairs.length : 0;
  if (failureRatio >= 0.5) {
    state.consecutiveRoundFailures++;
    yield {
      type: "content",
      content: `\n> Round ${round}: ${failedPairCount}/${pairs.length} pairs failed (provider stress). Consecutive bad rounds: ${state.consecutiveRoundFailures}.\n`,
    };
    if (state.consecutiveRoundFailures >= 2) {
      yield {
        type: "content",
        content: `\n> Circuit breaker: aborting debate after ${state.consecutiveRoundFailures} consecutive failure-heavy rounds — proceeding to synthesis with what we have.\n`,
      };
      yield roundRec("done", {
        leaderDecision: "circuit-break",
        leaderReason: "provider stress — circuit breaker",
        directive: roundDirective,
      });
      return "stop";
    }
  } else {
    state.consecutiveRoundFailures = 0;
  }
  return "next";
}
