/**
 * src/orchestrator/compaction-proposer.ts
 *
 * Ask the proposer model whether and what to compact, bounded by a per-attempt deadline and one
 * retry, with a forward-progress ping before each attempt.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports these names for its existing importers (and for the vi.mock overrides of
 * proposeCompaction in the compaction tests).
 */

import type { ModelMessage } from "ai";
import { resolveModelRuntime, resolveTemperatureParam, shouldDropParam } from "../providers/runtime.js";
import { generateTextStreamed } from "../providers/streamed-generate.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { exceedsModelInputBudget } from "./compaction-input-budget.js";
import { parseCompactionProposal } from "./compaction-proposal.js";
import { COMPACT_PROPOSER_SYSTEM_PROMPT } from "./compaction-proposer-prompt.js";
import { markProposerStalled } from "./compaction-stall-notice.js";
import { serializeConversation } from "./compaction-transcript-text.js";
import { pingTurnProgress } from "./turn-progress.js";

/**
 * A single action the compaction proposer model wants to take on one message.
 */
export interface CompactionProposeAction {
  messageIndex: number;
  action: "keep" | "drop" | "summarize";
  reason: string;
}

/**
 * The full decision returned by the compaction proposer model.
 */
export interface CompactionProposal {
  shouldCompact: boolean;
  reason: string;
  actions: CompactionProposeAction[];
}

/**
 * Round 4 (G8 HIGH): wall-clock budget for ONE proposer attempt, and the
 * bounded number of attempts. Default 30s x 2 attempts = 60s worst case for
 * this pre-check, well under the top-level turn watchdog's 120s idle window
 * — and each attempt gets its OWN fresh window via `pingTurnProgress()`
 * below regardless. Env-overridable; clamped to [1s, 120s] — the floor is
 * deliberately low enough for a fast, real-timer test (see
 * compaction-proposer-stall.test.ts) while still ruling out an accidental
 * near-zero value silently defeating the bound (0/negative would, per
 * llm-deadline.ts's own convention, arm no timer at all).
 */
function getProposerDeadlineMs(): number {
  const raw = Number.parseInt(process.env.MUONROI_COMPACTION_PROPOSER_TIMEOUT_MS ?? "", 10);
  if (Number.isFinite(raw) && raw >= 1_000 && raw <= 120_000) return raw;
  return 30_000;
}
const PROPOSER_MAX_ATTEMPTS = 2;

/**
 * Call the model to propose what to compact/keep/drop.
 * The model sees the current messages and decides whether compaction is needed at all.
 * Returns null if the proposer call fails (caller should fall back gracefully).
 *
 * Root cause it fixes (G8 HIGH, measured live — session 69e68c766fcf): this
 * call runs INSIDE the pre-stream setup of `executeToolEngine`, entirely
 * BEFORE the main model call's own `pingTurnProgress()` (tool-engine.ts).
 * It used to be a bare, unbounded `await` — no deadline, no forward-progress
 * ping. A slow (not hung) proposer round-trip therefore burned the ENTIRE
 * top-level turn watchdog idle window with ZERO signal, so a turn that was
 * legitimately still working got killed as "produced no output for 120s".
 * Fixed two ways: `pingTurnProgress()` before every attempt (same signal the
 * main call already sends, so this auxiliary call is no longer invisible to
 * the watchdog — see turn-progress.ts), and a bounded wall-clock deadline +
 * bounded retry (`withTimeoutSignal` + `withDeadlineRace`, the same
 * established non-streaming-LLM-call guard `llm-deadline.ts` already
 * provides for other pre-flight calls) so the call itself can no longer run
 * unbounded even if the provider genuinely stalls. On a final timeout,
 * `markProposerStalled` records a user-visible notice — the caller
 * (tool-engine.ts's pre-stream compaction check) surfaces it as a toast,
 * since this function is a plain `async function` with no way to yield one
 * itself. Claude Code parity: no hard no-output kill while work is ongoing.
 */
export async function proposeCompaction(
  modelId: string,
  messages: readonly ModelMessage[],
  signal?: AbortSignal,
  /** Prompt-cache affinity id (resolveModelRuntime `cacheSessionId`); metering unchanged. */
  cacheSessionId?: string,
): Promise<CompactionProposal | null> {
  const runtime = resolveModelRuntime(modelId, { stage: "compaction", cacheSessionId });
  const serialized = serializeConversation(messages);
  const deadlineMs = getProposerDeadlineMs();
  // The proposer returns per-message-index actions, so its input cannot be
  // head/tail-capped like the summary's. When the transcript does not fit the
  // proposer model's window, skip it (the caller's heuristic decides) instead
  // of sending a request the provider must refuse. Session c2fda568be6b,
  // 2026-11-06 11:19/11:39: "maximum context length is 262144 tokens. However,
  // you requested 857116 tokens" — plus a 30s+30s deadline burned every turn.
  const proposerWindow = runtime.modelInfo?.contextWindow ?? 0;
  if (exceedsModelInputBudget(serialized, proposerWindow)) {
    logger.file("warn", "orchestrator", "Compaction proposer skipped: transcript exceeds the proposer window", {
      modelId,
      contextWindow: proposerWindow,
      serializedChars: serialized.length,
    });
    return null;
  }

  for (let attempt = 1; attempt <= PROPOSER_MAX_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    const attemptController = new AbortController();
    pingTurnProgress();
    // The abort-signal's OWN timer is armed slightly LATER than the race
    // below — it exists only for clean HTTP-level cancellation, not as the
    // authoritative bound. `withDeadlineRace`'s identically-`deadlineMs`
    // timer is the caller-facing guarantee; giving the signal a small grace
    // window ensures the race's own, deterministically-worded timeout error
    // (matched by `isTimeout` below) is always what wins and gets thrown,
    // instead of racing two same-length timers against each other.
    const attemptSignal = signal ? AbortSignal.any([signal, attemptController.signal]) : attemptController.signal;
    const { signal: timedSignal, cleanup } = withTimeoutSignal(attemptSignal, deadlineMs + 2_000);
    let text: string;
    let finishReason: string | undefined;
    let reasoningChars = 0;
    let outputTokens: number | undefined;
    try {
      const result = await withDeadlineRace(
        () =>
          generateTextStreamed({
            model: runtime.model,
            system: COMPACT_PROPOSER_SYSTEM_PROMPT,
            prompt: `Current conversation messages:\n\n${serialized}\n\nDecide if compaction is needed and what to keep/drop/summarize. Return strict JSON.`,
            abortSignal: timedSignal,
            maxRetries: 1,
            ...resolveTemperatureParam(runtime, 0.1),
            // shouldDropParam — NOT capabilities.acceptsParam alone. The catalog can
            // say the model accepts `maxOutputTokens` while the OAuth provider
            // registry rejects it (`unsupportedParams`); ChatGPT Codex answers HTTP
            // 400 `Unsupported parameter: max_output_tokens`. Session bce44da8134d:
            // the proposer 400'd, the summary call below 400'd too, and the summary
            // throw killed the whole turn before streamText ever ran.
            ...(shouldDropParam(runtime, "maxOutputTokens") ? {} : { maxOutputTokens: 2048 }),
            ...(runtime.providerOptions ? { providerOptions: runtime.providerOptions } : {}),
          }),
        deadlineMs,
        "compaction proposer",
        signal,
      );
      // AI SDK may finish an aborted stream without yielding an error part.
      signal?.throwIfAborted();
      text = result.text.trim();
      finishReason = result.finishReason;
      reasoningChars = result.reasoningText?.length ?? 0;
      outputTokens = result.usage?.outputTokens;
    } catch (err) {
      // Losing the deadline race does not stop the provider's pending retry loop.
      // Abort its owner before removing the timer/listener or starting a retry.
      attemptController.abort(err);
      if (signal?.aborted) {
        cleanup();
        logger.debug("orchestrator", "Compaction proposer cancelled", {
          error: err instanceof Error ? err.message : String(err),
          attempt,
        });
        signal.throwIfAborted();
      }
      const isTimeout = err instanceof Error && /deadline|timeout/i.test(err.message);
      if (isTimeout && attempt < PROPOSER_MAX_ATTEMPTS) {
        logger.warn("orchestrator", "Compaction proposer stalled — bounded retry", { attempt, deadlineMs });
        cleanup();
        continue;
      }
      if (isTimeout) {
        markProposerStalled(
          `Compaction check timed out after ${PROPOSER_MAX_ATTEMPTS} attempt(s) (${Math.round(deadlineMs / 1000)}s each) — continuing without it.`,
        );
      }
      // Proposer failure is non-fatal — caller falls back to heuristic or no-compact.
      // Error instances serialize to "{}" via JSON.stringify (message/stack are
      // non-enumerable), so the logger's appendToFile/formatConsole JSON.stringify
      // path silently dropped the cause. Record message + a short stack head instead.
      const errMessage = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined;
      logger.warn("orchestrator", "Proposer failure", { error: errMessage, stack: errStack });
      cleanup();
      return null;
    }
    cleanup();

    const proposal = parseCompactionProposal(text, messages.length);
    if (!proposal)
      logger.file("warn", "orchestrator", "Compaction proposer rejected; using heuristic fallback", {
        reason:
          text.length === 0
            ? "empty-output"
            : finishReason === "length"
              ? "output-limit"
              : "invalid-or-ambiguous-proposal",
        textChars: text.length,
        reasoningChars,
        finishReason,
        outputTokens,
        attempt,
      });
    return proposal;
  }
  // Unreachable — every loop iteration either `return`s or `continue`s into
  // the next attempt, and the last attempt cannot `continue`.
  return null;
}
