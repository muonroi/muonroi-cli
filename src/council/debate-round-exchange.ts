/**
 * One debate round's pair exchanges.
 *
 * One job: run every surviving pair's exchange in parallel — round 1 answers the
 * partner's opening, later rounds answer the partner's latest position against
 * the running summary, steering and leader directive — record each turn in the
 * pair's log and on the panel ledger, and return the turns per pair. The four
 * speaker-turn blocks are kept as they were (two per round shape, a then b).
 */
import type { StreamChunk } from "../types/index.js";
import { debateWithRetry } from "./debate-calls.js";
import { formatSpeakerRoster } from "./debate-conductor.js";
import type { DebateLoopEnv, DebateRunState, RoundContext } from "./debate-run-state.js";
import { councilStreamLivenessReader, tracedAsync } from "./llm.js";
import { buildFollowupPrompt, buildResponsePrompt } from "./prompts.js";

/** One speaker turn as the exchange recorded it. */
export interface ExchangeTurn {
  label: string;
  text: string;
  toolCalls?: Array<{ toolName: string; result?: unknown }>;
  traces?: string[];
  failureReason?: string;
  attempts?: number;
  durationMs?: number;
}

/** One pair's turns this round; `error` is set when the pair's exchange threw. */
export interface PairExchangeResult {
  key: string;
  chunks: ExchangeTurn[];
  error: string | null;
}

export async function* runPairExchanges(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
): AsyncGenerator<StreamChunk, PairExchangeResult[], unknown> {
  const { spec, llm, signal, fallbackPool, debateLanguage, exchangeLogs, toolBudget, panelLedger } = env;
  const { round, roundItemFocus, pairs, steerBlock, leaderDirectiveBlock } = ctx;
  const pairResults = yield* tracedAsync(
    () =>
      Promise.all(
        pairs.map(async ({ a, b, key }) => {
          const log = exchangeLogs.get(key)!;
          const chunks: Array<{
            label: string;
            text: string;
            toolCalls?: Array<{ toolName: string; result?: unknown }>;
            traces?: string[];
            failureReason?: string;
            attempts?: number;
            durationMs?: number;
          }> = [];

          try {
            let aResponse: string;
            let bResponse: string;
            let aToolCalls: Array<{ toolName: string; result?: unknown }> = [];
            let bToolCalls: Array<{ toolName: string; result?: unknown }> = [];

            const aLabel = a.stance?.name ?? a.role;
            const bLabel = b.stance?.name ?? b.role;
            if (round === 1) {
              const aPrompt = buildResponsePrompt({
                speakerRole: a.role,
                partnerRole: b.role,
                speakerStance: a.stance,
                partnerStance: b.stance,
                speakerPosition: a.position,
                partnerPosition: b.position,
                spec,
                language: debateLanguage,
                focus: roundItemFocus?.text,
              });
              const aTraces: string[] = [];
              const aResult = await debateWithRetry(
                llm,
                a.model,
                aPrompt.system,
                aPrompt.prompt,
                signal,
                (t) => aTraces.push(t),
                toolBudget,
                fallbackPool,
                (usage, modelUsed) => panelLedger.recordUsage(aLabel, modelUsed, usage, `round ${round}`),
              );
              panelLedger.recordTurn(aLabel, a.model);
              aResponse = aResult.text;
              aToolCalls = aResult.toolCalls;
              log.push(`[${aLabel}]: ${aResponse}`);
              chunks.push({
                label: `[${aLabel}] → [${bLabel}]`,
                text: aResponse,
                toolCalls: aToolCalls,
                traces: aTraces,
                failureReason: aResult.failureReason,
                attempts: aResult.attempts,
                durationMs: aResult.durationMs,
              });

              const bPrompt = buildResponsePrompt({
                speakerRole: b.role,
                partnerRole: a.role,
                speakerStance: b.stance,
                partnerStance: a.stance,
                speakerPosition: b.position,
                partnerPosition: aResponse,
                spec,
                language: debateLanguage,
                focus: roundItemFocus?.text,
              });
              const bTraces: string[] = [];
              const bResult = await debateWithRetry(
                llm,
                b.model,
                bPrompt.system,
                bPrompt.prompt,
                signal,
                (t) => bTraces.push(t),
                toolBudget,
                fallbackPool,
                (usage, modelUsed) => panelLedger.recordUsage(bLabel, modelUsed, usage, `round ${round}`),
              );
              panelLedger.recordTurn(bLabel, b.model);
              bResponse = bResult.text;
              bToolCalls = bResult.toolCalls;
              log.push(`[${bLabel}]: ${bResponse}`);
              chunks.push({
                label: `[${bLabel}] → [${aLabel}]`,
                text: bResponse,
                toolCalls: bToolCalls,
                traces: bTraces,
                failureReason: bResult.failureReason,
                attempts: bResult.attempts,
                durationMs: bResult.durationMs,
              });
            } else {
              // No longer pass the full exchange history — `runningSummary` (LLM-
              // generated condensation) plus the partner's latest single position
              // is enough for the next stance turn. Replaying every prior message
              // is what caused the 3M-token requests in production.
              const aPrompt = buildFollowupPrompt({
                speakerRole: a.role,
                partnerRole: b.role,
                speakerStance: a.stance,
                partnerStance: b.stance,
                partnerPosition: b.position,
                speakerLastPosition: a.position,
                round,
                runningSummary: state.runningSummary,
                spec,
                language: debateLanguage,
                steering: steerBlock || undefined,
                leaderDirective: leaderDirectiveBlock || undefined,
                focus: roundItemFocus?.text,
              });
              const aTraces: string[] = [];
              const aResult = await debateWithRetry(
                llm,
                a.model,
                aPrompt.system,
                aPrompt.prompt,
                signal,
                (t) => aTraces.push(t),
                toolBudget,
                fallbackPool,
                (usage, modelUsed) => panelLedger.recordUsage(aLabel, modelUsed, usage, `round ${round}`),
              );
              panelLedger.recordTurn(aLabel, a.model);
              aResponse = aResult.text;
              aToolCalls = aResult.toolCalls;
              log.push(`[${aLabel}] (round ${round}): ${aResponse}`);
              chunks.push({
                label: `[${aLabel}] → [${bLabel}]`,
                text: aResponse,
                toolCalls: aToolCalls,
                traces: aTraces,
                failureReason: aResult.failureReason,
                attempts: aResult.attempts,
                durationMs: aResult.durationMs,
              });

              const bPrompt = buildFollowupPrompt({
                speakerRole: b.role,
                partnerRole: a.role,
                speakerStance: b.stance,
                partnerStance: a.stance,
                partnerPosition: aResponse,
                speakerLastPosition: b.position,
                round,
                runningSummary: state.runningSummary,
                spec,
                language: debateLanguage,
                steering: steerBlock || undefined,
                leaderDirective: leaderDirectiveBlock || undefined,
                focus: roundItemFocus?.text,
              });
              const bTraces: string[] = [];
              const bResult = await debateWithRetry(
                llm,
                b.model,
                bPrompt.system,
                bPrompt.prompt,
                signal,
                (t) => bTraces.push(t),
                toolBudget,
                fallbackPool,
                (usage, modelUsed) => panelLedger.recordUsage(bLabel, modelUsed, usage, `round ${round}`),
              );
              panelLedger.recordTurn(bLabel, b.model);
              bResponse = bResult.text;
              bToolCalls = bResult.toolCalls;
              log.push(`[${bLabel}] (round ${round}): ${bResponse}`);
              chunks.push({
                label: `[${bLabel}] → [${aLabel}]`,
                text: bResponse,
                toolCalls: bToolCalls,
                traces: bTraces,
                failureReason: bResult.failureReason,
                attempts: bResult.attempts,
                durationMs: bResult.durationMs,
              });
            }

            // Only update positions when response is non-empty (avoid clearing on LLM error)
            if (bResponse) b.position = bResponse;
            if (aResponse) a.position = aResponse;
            return { key, chunks, error: null as string | null };
          } catch (err: unknown) {
            return { key, chunks, error: err instanceof Error ? err.message : String(err) };
          }
        }),
      ),
    {
      phase: "exchange",
      label: `Discussion round ${round} (${pairs.length} pair${pairs.length === 1 ? "" : "s"})`,
      // Distinct speakers with their lens (A: live debate preview) — dedup by
      // formatted line so a speaker appearing in two pairs shows once.
      detail: formatSpeakerRoster(pairs.flatMap((p) => [p.a, p.b])),
      // THE case this exists for: each pair turn can run to the 5-min council
      // ceiling on a reasoning model, and Promise.all never pumps this
      // generator — `elapsedMs` freezes and a healthy 15-min round looks hung.
      // These counters come off the token stream, so they keep advancing.
      liveness: councilStreamLivenessReader(),
    },
  );
  return pairResults;
}
