/**
 * src/orchestrator/subagent-compactor.ts
 *
 * Phase B3 — in-loop message compaction for the sub-agent `streamText` call.
 *
 * Background:
 *   `wrapToolSetWithCap` (sub-agent-cap.ts) caps the SIZE of any one tool
 *   result and the CUMULATIVE chars of all results returned to the agent in
 *   one invocation. It does NOT prevent the AI SDK from re-sending every
 *   prior tool result on each subsequent round.
 *
 *   Concretely, on round N the prompt sent to the provider contains:
 *     system + user + [assistant tool-call, tool result] x (N-1)
 *
 *   Even with each tool result already trimmed to a few KB, 10+ rounds of
 *   accumulated history pushes billed input tokens into the hundreds of
 *   thousands. Session 7d36a8d94622 logged 324k cumulative input across 12
 *   rounds — the smoking gun for Phase B3.
 *
 * Fix:
 *   AI SDK v6's `streamText` accepts a `prepareStep({ messages, stepNumber })`
 *   callback that fires before each step and lets us return a rewritten
 *   `messages` array for that step. We use it to compact older tool results
 *   into short summary stubs while preserving:
 *     - All system messages verbatim
 *     - The first user message verbatim (the original task)
 *     - The last N tool-call/tool-result turns verbatim (default 3)
 *
 * Strategy details:
 *   A "tool turn" is a contiguous block of assistant messages that end with a
 *   tool-call and the immediately-following tool message(s) that carry the
 *   matching tool-result parts. We keep the trailing `keepLastTurns` turns
 *   intact and rewrite every earlier tool-result part to:
 *     [earlier tool_result for tool=X (id=Y) — N chars elided by sub-agent
 *      compactor; output: <first 200 chars>]
 *
 *   Assistant tool-call parts and free-form assistant text are kept as-is —
 *   the model needs the call shape to maintain coherent self-context, and
 *   text is usually small.
 *
 * Trigger:
 *   Only run when the cumulative char count of all message content exceeds
 *   the threshold (default 80_000 chars). Below the threshold compaction is
 *   a no-op (messages returned by identity).
 *
 * Env overrides:
 *   MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS — 20_000..500_000, default 80_000
 *   MUONROI_SUBAGENT_COMPACT_KEEP_LAST       — 1..20,           default 3
 *
 * Module layout (split by responsibility, docs/superpowers/plans/2026-12-20-subagent-compactor-split.md):
 *   this file runs the compaction pass and its ceiling-pressure escalation; the gate
 *   (subagent-compactor-gate.ts), keep-verbatim policy (-keep), tool-result stubs (-stub),
 *   elided-args marker (-args), reasoning strip (-reasoning), history measurement (-history),
 *   O3 hysteresis (compaction-hysteresis.ts) and Anthropic cache breakpoints
 *   (anthropic-prompt-caching.ts) live in their own modules and are re-exported below.
 */

import type { ModelMessage } from "ai";
import { stripAssistantToolCallArgs } from "./subagent-compactor-args.js";
import {
  computeDynamicParams,
  resolveOpts,
  SUBAGENT_COMPACT_DEFAULT_KEEP_LAST,
  type SubAgentCompactorOptions,
  shrinkKeepLastToTailBudget,
} from "./subagent-compactor-gate.js";
import { cumulativeMessageChars, findKeepFromIndex, sliceMessageHistory } from "./subagent-compactor-history.js";
import { stripAssistantReasoning } from "./subagent-compactor-reasoning.js";
import {
  isStubbedToolResult,
  isToolResultMessage,
  reportElidedToolResults,
  rewriteOlderToolMessage,
} from "./subagent-compactor-stub.js";

export { applyAnthropicPromptCaching, isAnthropicPromptCachingModel } from "./anthropic-prompt-caching.js";
export {
  applyCompactionHysteresis,
  type CompactionHysteresisState,
  initCompactionHysteresisState,
} from "./compaction-hysteresis.js";
export {
  buildElidedArgsInput,
  carriesElidedArgsMarker,
  isCompactorElisionMarker,
  MIN_ELIDE_ARGS_CHARS,
} from "./subagent-compactor-args.js";
export {
  CHARS_PER_TOKEN,
  type CompactionPressure,
  estimateCompactionPressure,
  G2_FIRST_ESCALATION_FILL,
  SUBAGENT_COMPACT_DEFAULT_KEEP_LAST,
  SUBAGENT_COMPACT_DEFAULT_THRESHOLD,
  type SubAgentCompactorOptions,
} from "./subagent-compactor-gate.js";
export { buildSlimContext, cumulativeMessageChars, sliceMessageHistory } from "./subagent-compactor-history.js";
export {
  extractFocusTerms,
  FOCUS_NOTE_MAX_CHARS,
  HIGH_VALUE_MCP_PREFIXES,
  IMPORTANT_TOOL_NAMES,
  isHighValueToolResult,
  previewMatchesFocus,
} from "./subagent-compactor-keep.js";
export { hasReasoningReplayMetadata } from "./subagent-compactor-reasoning.js";
export { isCompactedToolOutput } from "./subagent-compactor-stub.js";

/**
 * Compact a sub-agent message array in place-like fashion. The input is never
 * mutated. When compaction actually elides something a NEW array is returned.
 * On a no-op (below threshold, or too few tool turns to skip) the ORIGINAL input
 * array is returned BY REFERENCE so callers can detect "did not compact this
 * step" via identity (`compacted === input`). The B4 wiring in
 * message-processor.ts (pre-compaction warning + compaction note gating) and the
 * sub-agent wiring in stream-runner.ts both rely on this contract — returning a
 * fresh slice on a no-op silently made the warning dead and the note fire every
 * step.
 */
export function compactSubAgentMessages(
  messages: ReadonlyArray<ModelMessage>,
  opts: SubAgentCompactorOptions = {},
): ModelMessage[] {
  const resolved = resolveOpts(opts);
  const { outputPreviewChars, label, envelopeChars } = resolved;

  const messagesTotal = cumulativeMessageChars(messages);
  const total = messagesTotal + envelopeChars;

  const { effectiveThresholdChars, effectiveKeepLastTurns } = computeDynamicParams(total, resolved);

  // No-op: return the input BY REFERENCE (contract above) so `compacted === input`.
  // Identity contract: callers (tool-engine.ts, stream-runner.ts) use
  // `compacted !== stripped` to decide whether to fire recordCompaction. A false
  // identity change (new array with zero elision) produces phantom compaction
  // records — observed as 28 compactions / 0 elisions in session c43cc481a16e.
  // Fix: check threshold on the ORIGINAL total before slicing.
  if (total < effectiveThresholdChars) return messages as ModelMessage[];

  // Step 4: Hard-limit message history sent to the model to prevent token bloating.
  // Only slice when compaction is actually warranted (threshold exceeded), so the
  // slice's identity change pairs with real content reduction, not a phantom no-op.
  let processedMessages = messages;
  if (messages.length > 30) {
    processedMessages = sliceMessageHistory(messages, 30);
  }

  // O2 — after the fill-ratio shrink, further reduce keepLast so the verbatim
  // tail fits the byte budget (targets read-heavy tails that stay large at low
  // fill). No-op when tailBudgetChars is unset (sub-agent path).
  const budgetedKeepLast = shrinkKeepLastToTailBudget(
    processedMessages,
    effectiveKeepLastTurns,
    resolved.tailBudgetChars,
  );

  const keepFrom = findKeepFromIndex(processedMessages, budgetedKeepLast);
  if (keepFrom <= 0) return messages as ModelMessage[];

  // Walk older messages; rewrite fresh tool results into stubs, super-shrink
  // already-stubbed results (F1), and strip args off older assistant
  // tool-call shells (F1). The 1:1 assistant↔tool pairing required by the AI
  // SDK is preserved — only the CONTENT of each part is rewritten, never the
  // structure or count.
  let firstUserSeen = false;
  let lastAssistantIndex = -1;
  if (resolved.stripTailReasoning === true) {
    for (let i = processedMessages.length - 1; i >= 0; i--) {
      if (processedMessages[i]?.role === "assistant") {
        lastAssistantIndex = i;
        break;
      }
    }
  }
  const out: ModelMessage[] = [];
  for (let i = 0; i < processedMessages.length; i++) {
    const msg = processedMessages[i]!;
    if (i >= keepFrom) {
      out.push(
        resolved.stripTailReasoning && msg.role === "assistant" && i !== lastAssistantIndex
          ? stripAssistantReasoning(msg)
          : msg,
      );
      continue;
    }
    if (msg.role === "system") {
      out.push(msg);
      continue;
    }
    if (msg.role === "user" && !firstUserSeen) {
      out.push(msg);
      firstUserSeen = true;
      continue;
    }
    if (isToolResultMessage(msg)) {
      if (isStubbedToolResult(msg)) {
        // A3 cache-stability: an already-written stub is TERMINAL — push it
        // unchanged. The compactor runs once per streamText call in the
        // agentic loop; the former F1 super-shrink rewrote the stub's bytes on
        // every pass, which churned the OpenAI prompt-cache prefix (forensics:
        // 0% cache hit on calls 1-4, only stabilising by call 5). Keeping the
        // stub byte-identical makes compaction idempotent so the prefix caches
        // from call 2. The marginal extra shrink is not worth the cache loss.
        out.push(msg);
        continue;
      }
      out.push(
        rewriteOlderToolMessage(
          msg,
          outputPreviewChars,
          label,
          resolved.keepToolIds,
          resolved.persistArtifact,
          resolved.focusNote,
          resolved.focusTerms,
          resolved.forceElide,
        ),
      );
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      // Trim optional reasoning and large tool arguments from older turns.
      let processed = resolved.stripOldReasoning ? stripAssistantReasoning(msg) : msg;
      processed = stripAssistantToolCallArgs(processed);
      out.push(processed);
      continue;
    }
    out.push(msg);
  }
  reportElidedToolResults(messages, out, resolved.onElide);
  return out;
}

export interface CeilingFitResult {
  messages: ModelMessage[];
  /** 0 = already under budget (input returned by identity); 1-3 = pressure level applied. */
  level: number;
  estBefore: number;
  estAfter: number;
  /** False when even the strongest level could not get under budget; the gate stays the backstop. */
  fitted: boolean;
}

/**
 * Bring a worker's per-step prompt under the metered gate's hard input ceiling
 * BEFORE the request is sent, instead of letting the gate throw and fail the job.
 *
 * Why: the ordinary B3 pass is tuned for cost, not for the ceiling, and two of
 * its preferences are unbounded in size — `isHighValueToolResult` keeps any
 * read/grep/bash output mentioning "error|fail|done|..." verbatim at ANY length,
 * and the kept tail's reasoning is never stripped. Job gentle-violet-panda
 * (session 4edc02516a92, a test-fixing worker) had 28 of its 41 tool results,
 * 228,496 of 251,267 chars, classified keep-verbatim, and its last request
 * hit est 105,939 > 100,000 tokens (history 205,525 + tool_results 174,244 chars).
 *
 * `measureTokens` must count in the gate's own units (callers use the gate's
 * `analyzePrompt` over system + messages). Levels, weakest first:
 *   1. stub every older tool result regardless of keep-verbatim preferences,
 *      strip optional reasoning everywhere except the most recent assistant message;
 *   2. as 1 with a single verbatim tool turn;
 *   3. as 2, also stripping optional reasoning from the most recent assistant message.
 * Full content of everything stubbed goes to `persistArtifact`. The gate itself
 * is untouched: when nothing fits, the smallest view is returned with
 * `fitted:false` and the gate's throw still bounds the call.
 */
export function fitSubAgentMessagesToCeiling(
  messages: ReadonlyArray<ModelMessage>,
  opts: {
    budgetTokens: number;
    measureTokens: (messages: ReadonlyArray<ModelMessage>) => number;
    compactor?: SubAgentCompactorOptions;
  },
): CeilingFitResult {
  const estBefore = opts.measureTokens(messages);
  if (!(opts.budgetTokens > 0) || estBefore <= opts.budgetTokens)
    return { messages: messages as ModelMessage[], level: 0, estBefore, estAfter: estBefore, fitted: true };
  const baseKeep = Math.max(1, opts.compactor?.keepLastTurns ?? SUBAGENT_COMPACT_DEFAULT_KEEP_LAST);
  const levels: Array<{ keep: number; tailReasoning: true | "all" }> = [
    { keep: baseKeep, tailReasoning: true },
    { keep: 1, tailReasoning: true },
    { keep: 1, tailReasoning: "all" },
  ];
  let best: CeilingFitResult | null = null;
  for (let i = 0; i < levels.length; i++) {
    const compacted = compactSubAgentMessages(messages, {
      ...opts.compactor,
      thresholdChars: 0,
      keepLastTurns: levels[i]!.keep,
      stripOldReasoning: true,
      stripTailReasoning: levels[i]!.tailReasoning,
      forceElide: true,
      // The tail budget would re-shrink keepLast on its own schedule; the levels above own it here.
      tailBudgetChars: 0,
    });
    const estAfter = opts.measureTokens(compacted);
    best = { messages: compacted, level: i + 1, estBefore, estAfter, fitted: estAfter <= opts.budgetTokens };
    if (best.fitted) break;
  }
  return best!;
}
