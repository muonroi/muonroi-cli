import type { ModelMessage } from "ai";
import { extractPreservedBlocks, PRESERVE_CLOSE, PRESERVE_OPEN } from "../flow/compaction/preserve.js";
import { isMetaAnalysisPrompt } from "../pil/layer6-output.js";
import { minimalReasoningProviderOptions } from "../providers/capabilities.js";
import {
  resolveMaxOutputTokensParam,
  resolveModelRuntime,
  resolveTemperatureParam,
  shouldDropParam,
} from "../providers/runtime.js";
import { generateTextStreamed } from "../providers/streamed-generate.js";
import type { ModelInfo } from "../types/index.js";
import { normalizeCacheUsage } from "../usage/cache-usage.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { parseCompactionProposal } from "./compaction-proposal.js";
import { COMPACT_PROPOSER_SYSTEM_PROMPT } from "./compaction-proposer-prompt.js";
import { markProposerStalled } from "./compaction-stall-notice.js";
import { containsEncryptedReasoning } from "./reasoning";
import { countTokens } from "./token-counter.js";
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

export interface CompactionSettings {
  reserveTokens: number;
  keepRecentTokens: number;
}

export interface CutPointResult {
  firstKeptIndex: number;
  turnStartIndex: number;
  isSplitTurn: boolean;
}

export interface PreparedCompaction {
  previousSummary?: string;
  messagesToSummarize: ModelMessage[];
  turnPrefixMessages: ModelMessage[];
  keptMessages: ModelMessage[];
  firstKeptIndex: number;
  isSplitTurn: boolean;
  tokensBefore: number;
  settings: CompactionSettings;
  checkpointLedger?: CheckpointLedger;
}

export interface CheckpointLedger {
  workingRevision?: number;
  hasDelegationLedger?: boolean;
}

const CHECKPOINT_LEDGER_HEADER = "[Historical checkpoint.";
export const LEDGER_CHECKPOINT_MAX_TOKENS = 3_000;
const CHECKPOINT_TRIMMED =
  "[Older checkpoint details omitted. Use the host ledgers and exact artifact IDs for recovery.]";
const ORIGINAL_REQUEST_HEADER = "[Original user request — verbatim historical text]";

export function isOriginalRequestMessage(message: ModelMessage): boolean {
  return message.role === "system" && message.content.startsWith(`${ORIGINAL_REQUEST_HEADER}\n`);
}

/** Keep the first genuine user request separate from generated checkpoint prose. */
export function retainOriginalUserRequest(
  source: readonly ModelMessage[],
  kept: readonly ModelMessage[] = [],
): ModelMessage | null {
  const original = source.find(isOriginalRequestMessage);
  if (original) return original;
  for (const message of source) {
    if (message.role !== "user") continue;
    const text = extractUserContent(message.content);
    if (!text.trim() || /^\[background (?:jobs finished|worker messages)\]/.test(text.trimStart())) continue;
    return kept.includes(message) ? null : { role: "system", content: `${ORIGINAL_REQUEST_HEADER}\n${text}` };
  }
  return null;
}

/** Host ledger facts replace generated claims about what is currently running or pending. */
export function reconcileCheckpointSummary(summary: string, ledger: CheckpointLedger): string {
  const hasWorkingSet = ledger.workingRevision !== undefined;
  if (!hasWorkingSet && !ledger.hasDelegationLedger) return summary;
  const header = hasWorkingSet
    ? `${CHECKPOINT_LEDGER_HEADER} Use working-set revision ${ledger.workingRevision} for current progress and the host job ledger or delegation_list for worker status.]`
    : `${CHECKPOINT_LEDGER_HEADER} Use the host job ledger or delegation_list for current worker status.]`;
  const { cleaned, blocks } = extractPreservedBlocks(summary);
  const prose = blocks.reduce((text, block) => text.replace(block.id, ""), cleaned);
  const withPreserved = (text: string) =>
    [text, ...blocks.map((block) => `${PRESERVE_OPEN}${block.content}${PRESERVE_CLOSE}`)].join("\n\n");
  const body: string[] = [];
  let omittedLevel = 0;
  let fence = "";
  for (const line of prose.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      if (!omittedLevel) body.push(line);
      continue;
    }
    if (fence) {
      if (!omittedLevel) body.push(line);
      continue;
    }
    if (line.startsWith(CHECKPOINT_LEDGER_HEADER)) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (omittedLevel && level > omittedLevel) continue;
      omittedLevel = 0;
      if (/\b(?:current state|in progress)\b/i.test(heading[2]!)) {
        if (hasWorkingSet) omittedLevel = level;
        else body.push(`${heading[1]} Historical status`);
        continue;
      }
    }
    if (!omittedLevel) body.push(line);
  }

  const text = `${header}\n\n${body.join("\n").trim()}`.trimEnd();
  if (countTokens(text) <= LEDGER_CHECKPOINT_MAX_TOKENS) return withPreserved(text);
  // Keep complete lines at both ends. Never cut a path, version digest or
  // tool-call ID in half to meet the visible token budget.
  const available = LEDGER_CHECKPOINT_MAX_TOKENS - countTokens(`${header}\n\n${CHECKPOINT_TRIMMED}`) - 8;
  const take = (lines: string[], limit: number) => {
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      const length = countTokens(`${line}\n`);
      if (used + length > limit) break;
      used += length;
      kept.push(line);
    }
    return kept;
  };
  const head = take(body, Math.floor(available * 0.65));
  const tail = take(body.slice(head.length).reverse(), Math.floor(available * 0.35)).reverse();
  const bounded = [header, head.join("\n"), CHECKPOINT_TRIMMED, tail.join("\n")].filter(Boolean).join("\n\n");
  return withPreserved(
    countTokens(bounded) <= LEDGER_CHECKPOINT_MAX_TOKENS ? bounded : `${header}\n\n${CHECKPOINT_TRIMMED}`,
  );
}

const TOOL_RESULT_MAX_CHARS = 8000;
const MIN_KEPT_TOKENS_ON_RETRY = 4000;

export const DEFAULT_RESERVE_TOKENS = 16_384;
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
export const POST_TURN_MIN_TOKENS = 2_000;
export const COMPACTION_MAX_OUTPUT_TOKENS = 4_096;
// Meta-analysis (agent/PIL self-eval) summaries are capped tighter than normal
// to prevent runaway summaries (session df2dbb878984: 73k input → 14k-char
// summary). Default 1536 (was a hard 1024) — modestly more fidelity now that
// anti-mù recovery (layer3 surfacing + the in-process/disk artifact cache)
// backstops detail loss, still ~2.3x below the 14k-char problem. Tune per machine
// with MUONROI_META_COMPACT_MAX_TOKENS (clamped 512..COMPACTION_MAX_OUTPUT_TOKENS).
export const COMPACTION_META_MAX_OUTPUT_TOKENS = 1_536;

export function metaCompactionMaxTokens(): number {
  const raw = Number(process.env.MUONROI_META_COMPACT_MAX_TOKENS);
  if (Number.isFinite(raw) && raw >= 512 && raw <= COMPACTION_MAX_OUTPUT_TOKENS) return Math.floor(raw);
  return COMPACTION_META_MAX_OUTPUT_TOKENS;
}
export const TOOL_RESULT_MAX_CHARS_CONFIGURABLE = 8000;
export const COMPACTION_SUMMARY_HEADER = "[Context checkpoint summary]";

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant.

Do not continue the conversation. Do not answer any questions from the conversation.
Only output a structured checkpoint summary that another coding agent can use to continue the work.

CRITICAL: The agent reading this summary must NEVER redo completed work. Mark completed items clearly.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this exact format:

## Goal
[What the user is trying to accomplish]

## Active Plan
- **Plan file**: [path to PLAN.md or plan document being followed, or "(none)" if no explicit plan]
- **Plan step**: [current step number and description, e.g. "Step 3/7: implement layer6-output.ts", or "(none)"]
- **Plan source**: [e.g. "/flow:execute-phase", "/flow:quick", "manual", or "(none)"]

## Constraints & Preferences
- [Requirements, preferences, or constraints]
- [(none) if none were mentioned]

## Progress
### ✅ DONE — DO NOT REDO
- [x] [Completed work — be specific: file changed, test passed, command ran]

### 🔄 In Progress (resume here)
- [ ] [Current work with exact state: e.g. "editing src/foo.ts — halfway through refactor"]

### ❌ Blocked
- [Any active blockers with root cause if known]

## Session Notes
- [Important observations, warnings, or gotchas discovered during the session]
- [(none) if not applicable]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [The very next action to take — be specific enough that the agent can act without re-reading the conversation]

## Critical Context
- [Important details needed to continue]
- [(none) if not applicable]

## Critical Data
- **File paths mentioned**: [list all file paths exactly as they appear]
- **Function/method names**: [list all function/method names]
- **Error messages**: [copy verbatim any error messages]
- **Key numbers/results**: [list important numbers, query results, or metrics]

## Kept Artifacts (recover exact local contents with retrieve_tool_result; if an ID is unknown, use retrieve_tool_result({view:"index",query:"relevant path or tool name"}); EE availability is independent)
- toolCallId | toolName | first120chars | reason (high-value|KEEP_TOOL_IDS|recent-turn|error)
- Preserve the original user goal, outstanding deliverables and acceptance criteria separately from completed helper/preflight scope. A plan pass or a partial result is not whole-task completion.

Keep opaque toolCallId, jobId and resultVersion values complete and byte-for-byte unchanged; never abbreviate IDs or replace them with prefixes. Keep it concise, but preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are new conversation messages to incorporate into the existing summary provided below.

Update the existing structured summary with new information. Rules:
- Preserve still-relevant information from the previous summary
- Preserve the original user goal, remaining deliverables, acceptance criteria and next action separately from completed helper/preflight scope; a plan pass is not implementation completion.
- Add new progress, decisions, and critical context
- Move completed items from "In Progress" to "Done" (✅ DONE — DO NOT REDO) when appropriate
- Update "Active Plan" step if the current step has advanced
- Update "Next Steps" based on the current state
- Append new observations to "Session Notes"
- Preserve exact file paths, function names, and error messages

## Critical Data
- Preserve exact file paths, function names, error messages (verbatim), and key numbers/results

## Kept Artifacts
- (carry forward or add new high-fidelity toolCallId | tool | reason from this increment)
- Preserve complete opaque toolCallId/jobId/resultVersion values without shortening. Unknown IDs are discoverable locally with retrieve_tool_result({view:"index"}); an exact-ID miss does not mean evidence was deleted. EE is not required for this recovery.

Use the exact same section structure as the existing summary format.`;

const TURN_PREFIX_SUMMARIZATION_PROMPT = `This is the early prefix of a single turn that was too large to keep in full. The recent suffix is still available.

Summarize only what is needed so another coding agent can understand the retained suffix.
CRITICAL: List all completed steps explicitly so the agent does not redo them.

Use this exact format:

## Original Request
[What the user asked for in this turn]

## Early Progress — COMPLETED (DO NOT REDO)
- [x] [Each completed step before the suffix — be specific: file edited, test ran, etc.]

## Current State
- [Exact state at the cut point: what was just done, what variable/file is mid-edit]
- [Keep the full user goal, completed partial scope, remaining deliverables and next acceptance check distinct]

## Context For Suffix
- [Information needed to understand the kept recent messages]
- Preserve full opaque toolCallId/jobId/resultVersion references byte-for-byte. Recover unknown IDs with retrieve_tool_result({view:"index"}); EE is not required.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getTextParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];

  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
      continue;
    }
    if (part.type === "reasoning" && typeof part.text === "string") {
      if (!containsEncryptedReasoning(part.text)) {
        parts.push(part.text);
      }
      continue;
    }
    if (part.type === "reasoning" && typeof part.reasoning === "string") {
      if (!containsEncryptedReasoning(part.reasoning)) {
        parts.push(part.reasoning);
      }
    }
  }
  return parts;
}

function stringifyForSummary(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (err) {
    // Unserializable tool payload in the compaction summary: use its string form.
    logger.debug("orchestrator", "compaction summary stringify failed — using String()", {
      error: err instanceof Error ? err.message : String(err),
    });
    return String(value);
  }
}

function truncateForSummary(text: string, maxChars = TOOL_RESULT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  // Keep head + tail. Errors, exit codes, and summaries usually live at the end of long
  // tool outputs; head-only truncation routinely drops the most diagnostic lines.
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headChars)}\n\n[... ${omitted} more characters truncated ...]\n\n${text.slice(-tailChars)}`;
}

function hashString(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h.toString(36);
}

const DEDUP_MIN_CHARS = 500;

/**
 * Dedup identical tool-result payloads inside a slice destined for summarization.
 * Repeated reads of an unchanged file inflate the summarize prompt with
 * (truncated) duplicates that cost tokens and add zero new context.
 */
function dedupToolResultsWithState(messages: ModelMessage[], seenHashes: Set<string>): ModelMessage[] {
  return messages.map((msg) => {
    if (msg.role !== "tool" || !Array.isArray(msg.content)) return msg;
    const parts = msg.content as unknown[];
    const newContent = parts.map((part) => {
      if (!isRecord(part) || part.type !== "tool-result") return part;
      const serialized = stringifyForSummary((part as Record<string, unknown>).output);
      if (serialized.length < DEDUP_MIN_CHARS) return part;
      const hash = hashString(serialized);
      if (seenHashes.has(hash)) {
        const toolName =
          typeof (part as Record<string, unknown>).toolName === "string"
            ? ((part as Record<string, unknown>).toolName as string)
            : "tool";
        return {
          ...(part as Record<string, unknown>),
          output: `[Identical to earlier ${toolName} result; ${serialized.length} chars elided]`,
        };
      }
      seenHashes.add(hash);
      return part;
    });
    return { ...msg, content: newContent as typeof msg.content };
  });
}

export function extractUserContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
      continue;
    }
    if (part.type === "image") {
      parts.push("[Image]");
      continue;
    }
    if (part.type === "file") {
      const filename = typeof part.filename === "string" ? part.filename : null;
      parts.push(filename ? `[File: ${filename}]` : "[File]");
    }
  }
  return parts.join("\n");
}

function extractAssistantText(content: unknown): string {
  return getTextParts(content).join("\n");
}

function extractToolCallText(content: unknown): string[] {
  if (!Array.isArray(content)) return [];

  const toolCalls: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "tool-call") continue;
    const toolName = typeof part.toolName === "string" ? part.toolName : "tool";
    const input = isRecord(part.input) ? part.input : {};
    const args = Object.entries(input)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(", ");
    toolCalls.push(`${toolName}(${args})`);
  }
  return toolCalls;
}

function extractToolResultText(content: unknown): string[] {
  if (!Array.isArray(content)) return [];

  const toolResults: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "tool-result") continue;
    toolResults.push(truncateForSummary(stringifyForSummary(part.output)));
  }
  return toolResults;
}

export function createCompactionSummaryMessage(summary: string): ModelMessage {
  return {
    role: "system",
    content: `${COMPACTION_SUMMARY_HEADER}\n${summary.trim()}`,
  };
}

export function isCompactionSummaryMessage(message: ModelMessage | undefined): boolean {
  return message?.role === "system" && typeof message.content === "string"
    ? message.content.startsWith(COMPACTION_SUMMARY_HEADER)
    : false;
}

export function getCompactionSummaryText(message: ModelMessage | undefined): string | null {
  if (!isCompactionSummaryMessage(message) || typeof message?.content !== "string") {
    return null;
  }
  return message.content.slice(COMPACTION_SUMMARY_HEADER.length).trim();
}

/**
 * Round 10 (G8 HIGH A follow-up): local-data-only file paths mentioned in
 * tool-call arguments across a span of messages about to be dropped by
 * compaction — no LLM involved, so this is safe to run even when EVERY
 * summarizer model is failing. AI SDK v6 uses `input`; older snapshots used
 * `args` — accept both (mirrors `convergence-mirror.ts`'s exact pattern).
 * Order matches that module's diagnostic priority for a single arg per call;
 * here every plausible path-shaped key is checked since a mechanical stub
 * has no other signal to offer.
 */
function collectTouchedFilesFromMessages(messages: readonly ModelMessage[], cap = 8): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<Record<string, unknown>>) {
      if (!part || part.type !== "tool-call") continue;
      const args = (part.input ?? part.args ?? {}) as Record<string, unknown>;
      for (const key of ["path", "file_path", "filePath", "file"]) {
        const raw = args[key];
        if (typeof raw !== "string") continue;
        const p = raw.trim();
        if (!p || seen.has(p)) continue;
        seen.add(p);
        out.push(p);
        if (out.length >= cap) return out;
      }
    }
  }
  return out;
}

/**
 * Round 10 (G8 HIGH A) — deterministic, NO-LLM fallback for when EVERY
 * summarizer model has failed (see `compactForContext`'s retry chain: compact
 * model, then the session's main model, then this). Compaction must never
 * give up entirely — a persistent provider quirk on one model must not mean
 * "context grows without bound forever" — so this always succeeds and always
 * shrinks the kept window by the same amount a real summary would have,
 * just with a plain, honest stub instead of a synthesized narrative.
 */
export function buildMechanicalCompactionStub(preparation: PreparedCompaction): string {
  const dropped = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  const files = collectTouchedFilesFromMessages(dropped);
  const filesLine = files.length > 0 ? ` Key files touched: ${files.join(", ")}.` : "";
  return (
    `[Mechanical compaction — no LLM available] ${dropped.length} earlier message(s) elided after every ` +
    `summarizer model failed.${filesLine} Re-read any file above if its current contents matter for this turn.`
  );
}

function messageToString(message: ModelMessage): string {
  switch (message.role) {
    case "user":
      return extractUserContent(message.content);
    case "assistant": {
      const text = extractAssistantText(message.content);
      const toolCalls = extractToolCallText(message.content).join("; ");
      return toolCalls ? `${text}\n${toolCalls}` : text;
    }
    case "tool":
      return extractToolResultText(message.content).join("\n");
    case "system":
      return typeof message.content === "string" ? message.content : getTextParts(message.content).join("\n");
    default:
      return stringifyForSummary((message as { content?: unknown }).content);
  }
}

export function estimateMessageTokens(message: ModelMessage): number {
  if (typeof message.content === "string") return countTokens(message.content);
  // Sizing must use full structured text, never the shortened summarizer view.
  // Binary media uses provider-specific accounting; do not tokenize base64 as text.
  const parts = message.content.filter((part) => part.type !== "image" && part.type !== "file");
  return countTokens(JSON.stringify(parts));
}

export function estimateConversationTokens(
  systemPrompt: string,
  messages: readonly ModelMessage[],
  inFlightText = "",
): number {
  const systemTokens = countTokens(systemPrompt) + (inFlightText ? countTokens(inFlightText) : 0);
  return systemTokens + messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

export function shouldCompactContext(
  contextTokens: number,
  contextWindow: number,
  settings: CompactionSettings,
): boolean {
  return contextTokens > contextWindow - settings.reserveTokens;
}

/**
 * Cross-turn anti-thrash guard: true when a post-turn compaction should be
 * SKIPPED because too few new tokens have accumulated since the last
 * compaction's `tokensAfter` — i.e. the cache-reset cost would not be
 * amortized (observed: session ff932f8568e8 re-compacted after only ~14K
 * new tokens against a 20K floor).
 *
 * `lastAfter === null` means no prior compaction this session — never skip.
 */
export function isCompactionThrash(tokens: number, lastAfter: number | null, minNew: number): boolean {
  return lastAfter !== null && tokens - lastAfter < minNew;
}

function isValidCutPoint(message: ModelMessage): boolean {
  return message.role !== "tool";
}

function findTurnStartIndex(messages: ModelMessage[], entryIndex: number, startIndex: number): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (messages[i]?.role === "user") {
      return i;
    }
  }
  return -1;
}

export function findCutPoint(messages: ModelMessage[], startIndex: number, keepRecentTokens: number): CutPointResult {
  const cutPoints: number[] = [];
  for (let i = startIndex; i < messages.length; i++) {
    if (isValidCutPoint(messages[i])) {
      cutPoints.push(i);
    }
  }

  if (cutPoints.length === 0) {
    return { firstKeptIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }

  let accumulatedTokens = 0;
  let cutIndex = cutPoints[0];

  for (let i = messages.length - 1; i >= startIndex; i--) {
    accumulatedTokens += estimateMessageTokens(messages[i]);
    if (accumulatedTokens >= keepRecentTokens) {
      cutIndex = cutPoints.find((index) => index >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  const cutMessage = messages[cutIndex];
  const isUserMessage = cutMessage?.role === "user";
  const turnStartIndex = isUserMessage ? -1 : findTurnStartIndex(messages, cutIndex, startIndex);

  return {
    firstKeptIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !isUserMessage && turnStartIndex !== -1,
  };
}

export function prepareCompaction(
  messages: ModelMessage[],
  systemPrompt: string,
  settings: CompactionSettings,
): PreparedCompaction | null {
  const previousSummary = getCompactionSummaryText(messages[0]) ?? undefined;
  const boundaryStart = previousSummary ? 1 : 0;
  if (boundaryStart >= messages.length) {
    return null;
  }

  const cutPoint = findCutPoint(messages, boundaryStart, settings.keepRecentTokens);
  const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptIndex;
  const rawHistory = messages.slice(boundaryStart, Math.max(boundaryStart, historyEnd));
  const rawTurnPrefix = cutPoint.isSplitTurn ? messages.slice(cutPoint.turnStartIndex, cutPoint.firstKeptIndex) : [];
  // Shared dedup state — second occurrence of a duplicate tool-result gets stubbed
  // even when the first occurrence is in the history slice and the second in the prefix.
  const dedupState = new Set<string>();
  const messagesToSummarize = dedupToolResultsWithState(rawHistory, dedupState);
  const turnPrefixMessages = dedupToolResultsWithState(rawTurnPrefix, dedupState);
  // keptMessages stay verbatim — they live in the active conversation, not the summarize prompt.
  const keptMessages = messages.slice(cutPoint.firstKeptIndex);
  const tokensBefore = estimateConversationTokens(systemPrompt, messages);

  if (keptMessages.length === 0) {
    return null;
  }

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return null;
  }

  return {
    previousSummary,
    messagesToSummarize,
    turnPrefixMessages,
    keptMessages,
    firstKeptIndex: cutPoint.firstKeptIndex,
    isSplitTurn: cutPoint.isSplitTurn,
    tokensBefore,
    settings,
  };
}

export function relaxCompactionSettings(settings: CompactionSettings): CompactionSettings {
  return {
    ...settings,
    keepRecentTokens: Math.max(MIN_KEPT_TOKENS_ON_RETRY, Math.floor(settings.keepRecentTokens / 2)),
  };
}

export function serializeConversation(messages: readonly ModelMessage[]): string {
  const parts: string[] = [];

  for (const message of messages) {
    if (isCompactionSummaryMessage(message)) {
      const summary = getCompactionSummaryText(message);
      if (summary) {
        parts.push(`[Previous summary]: ${summary}`);
      }
      continue;
    }

    if (message.role === "user") {
      const content = extractUserContent(message.content).trim();
      if (content) parts.push(`[User]: ${content}`);
      continue;
    }

    if (message.role === "assistant") {
      const text = extractAssistantText(message.content).trim();
      const toolCalls = extractToolCallText(message.content);
      if (text) parts.push(`[Assistant response]: ${text}`);
      if (toolCalls.length > 0) parts.push(`[Tool call]: ${toolCalls.join("; ")}`);
      continue;
    }

    if (message.role === "tool") {
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!isRecord(part)) continue;
          const r = part as Record<string, unknown>;
          if (r.type !== "tool-result") continue;
          const toolName = typeof r.toolName === "string" ? r.toolName : "unknown";
          const result = truncateForSummary(stringifyForSummary(r.output));
          if (result.trim()) parts.push(`[Tool result from ${toolName}]: ${result}`);
        }
      } else {
        // Fallback for string content
        const text = String(message.content).trim();
        if (text) parts.push(`[Tool result]: ${text}`);
      }
      continue;
    }

    if (message.role === "system") {
      const content =
        typeof message.content === "string" ? message.content.trim() : getTextParts(message.content).join("\n").trim();
      if (content) parts.push(`[System]: ${content}`);
    }
  }

  return parts.join("\n\n");
}

export interface CompactionUsage {
  promptTokens: number;
  completionTokens: number;
  /** Cache reads of the summary call(s); absent when the provider reported no cache field. */
  cacheReadTokens?: number;
  /** Cache writes of the summary call(s); absent when the provider reported none. */
  cacheWriteTokens?: number;
}

export interface CompactionSummaryResult {
  summary: string;
  usage: CompactionUsage;
}

/**
 * Below this many characters, a summary the provider cut off at the output
 * limit (`finishReason: "length"`) carries less than the deterministic
 * mechanical stub does, so it is rejected instead of replacing history.
 */
export const COMPACTION_TRUNCATED_MIN_CHARS = 400;

/**
 * A summarizer call that RETURNED but produced no usable summary. Thrown so the
 * caller's existing fallback chain (other model, then the mechanical stub)
 * handles it exactly like a provider error.
 *
 * Measured (session 4edc02516a92): 15 of 74 compactions stored an EMPTY
 * summary - ids 315, 324, 328, 331, 333, 345, 348, 367, 382, 383, 384, 386,
 * 387, 390, 394 - each billed exactly its output cap (1536/3072/4096/5632/8192
 * output tokens, step-3.7-flash) with zero text, and `compactForContext`
 * replaced history with it because it only fell back on a THROW.
 */
export class CompactionSummaryRejectedError extends Error {
  constructor(
    readonly reason: "empty" | "truncated-short",
    readonly modelId: string,
    readonly finishReason: string | undefined,
    readonly outputTokens: number,
    readonly budget: number | undefined,
    readonly textChars: number,
    readonly reasoningChars: number,
  ) {
    super(
      `compaction summary rejected (${reason}): model=${modelId} finishReason=${finishReason ?? "unknown"} ` +
        `outputTokens=${outputTokens} budget=${budget ?? "provider-default"} textChars=${textChars} reasoningChars=${reasoningChars}`,
    );
    this.name = "CompactionSummaryRejectedError";
  }
}

/** Throws {@link CompactionSummaryRejectedError} when a returned summary is unusable. */
export function assertUsableCompactionSummary(
  modelId: string,
  result: { text: string; finishReason?: string; reasoningText?: string },
  outputTokens: number,
  budget: number | undefined,
): void {
  const text = result.text.trim();
  const reason =
    text.length === 0
      ? "empty"
      : result.finishReason === "length" && text.length < COMPACTION_TRUNCATED_MIN_CHARS
        ? "truncated-short"
        : null;
  if (!reason) return;
  const reasoningChars = result.reasoningText?.length ?? 0;
  logger.warn("orchestrator", "[compaction] summarizer returned an unusable summary; using fallback chain", {
    reason,
    modelId,
    finishReason: result.finishReason,
    outputTokens,
    budget,
    textChars: text.length,
    reasoningChars,
  });
  throw new CompactionSummaryRejectedError(
    reason,
    modelId,
    result.finishReason,
    outputTokens,
    budget,
    text.length,
    reasoningChars,
  );
}

/**
 * Tokens a FAILED summarizer attempt was billed for, keyed by the thrown error.
 *
 * A rejected summary (see {@link CompactionSummaryRejectedError}) is a call that
 * RETURNED: the provider billed its full input and every output token it spent
 * reasoning. Session 4edc02516a92 shows that spend is the whole problem (15
 * empty summaries, each at its output cap), yet once rejection became a throw
 * the caller recorded nothing — cost became invisible exactly where it leaks.
 * The caller reads this to attribute the waste in usage_events.
 */
const billedUsageByError = new WeakMap<object, CompactionUsage>();

function attachBilledCompactionUsage(err: unknown, usage: CompactionUsage): void {
  if (typeof err !== "object" || err === null) return;
  billedUsageByError.set(err, usage);
}

/** Tokens billed by the failed attempt(s) behind `err`; zero when none were (e.g. the provider threw first). */
export function getBilledCompactionUsage(err: unknown): CompactionUsage {
  if (typeof err !== "object" || err === null) return emptyUsage();
  return billedUsageByError.get(err) ?? emptyUsage();
}

/**
 * Read a summary call's usage. Cache fields go through the shared normalizer
 * (N1: this used to keep prompt/completion only, so every compaction row
 * recorded 0 cache for every provider). Per-step usage is preferred for cache
 * fields because the summed total drops raw provider fields.
 */
function readUsage(result: {
  usage?: unknown;
  steps?: Array<{ usage?: unknown; providerMetadata?: unknown }>;
}): CompactionUsage {
  const usage = result.usage;
  if (!isRecord(usage)) return { promptTokens: 0, completionTokens: 0 };
  const prompt =
    typeof usage.inputTokens === "number"
      ? usage.inputTokens
      : typeof (usage as Record<string, unknown>).promptTokens === "number"
        ? (usage as { promptTokens: number }).promptTokens
        : 0;
  const completion =
    typeof usage.outputTokens === "number"
      ? usage.outputTokens
      : typeof (usage as Record<string, unknown>).completionTokens === "number"
        ? (usage as { completionTokens: number }).completionTokens
        : 0;
  const caches = result.steps?.length
    ? result.steps.map((s) => normalizeCacheUsage(s.usage, s.providerMetadata))
    : [normalizeCacheUsage(usage)];
  const out: CompactionUsage = { promptTokens: prompt, completionTokens: completion };
  const read = sumDefinedTokens(caches.map((c) => c.cacheReadTokens));
  const write = sumDefinedTokens(caches.map((c) => c.cacheWriteTokens));
  if (read !== undefined) out.cacheReadTokens = read;
  if (write !== undefined) out.cacheWriteTokens = write;
  return out;
}

/** Sum of the defined values; undefined when none is defined (unknown ≠ 0). */
function sumDefinedTokens(values: Array<number | undefined>): number | undefined {
  const present = values.filter((v): v is number => v !== undefined);
  return present.length > 0 ? present.reduce((a, b) => a + b, 0) : undefined;
}

async function summarizeConversation(
  modelId: string,
  messages: ModelMessage[],
  reserveTokens: number,
  customInstructions?: string,
  previousSummary?: string,
  promptOverride?: string,
  signal?: AbortSignal,
  visibleLimit?: number,
  cacheSessionId?: string,
): Promise<CompactionSummaryResult> {
  const serialized = serializeConversation(messages);
  const promptParts = [serialized];

  // Improvement from session df2dbb878984 analysis: detect meta-analysis (self-evaluation of agent/PIL)
  // and force tighter maxOutputTokens to prevent 14k+ char summaries (see DB compaction at seq 52, 73k tokens -> 14k chars).
  const userText = messages.map((m) => extractUserContent(m.content)).join("\n");
  const isMeta = isMetaAnalysisPrompt(userText);
  const defaultMax = isMeta
    ? Math.min(metaCompactionMaxTokens(), Math.max(512, Math.floor(reserveTokens * 0.5)))
    : Math.min(COMPACTION_MAX_OUTPUT_TOKENS, Math.max(512, Math.floor(reserveTokens * 0.8)));
  const effectiveMax = visibleLimit === undefined ? defaultMax : Math.min(defaultMax, visibleLimit);

  if (previousSummary) {
    promptParts.push(`Existing summary:\n${previousSummary}`);
  }

  const basePrompt = promptOverride ?? (previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT);
  promptParts.push(basePrompt);

  if (customInstructions?.trim()) {
    promptParts.push(`Additional focus: ${customInstructions.trim()}`);
  }

  const runtime = resolveModelRuntime(modelId, { cacheSessionId });
  // Ask for the cheapest reasoning the provider exposes: output tokens are
  // shared with reasoning, and a summary whose budget is spent thinking comes
  // back empty (see CompactionSummaryRejectedError). Providers with no knob
  // return undefined and the merge is a no-op.
  const providerOptions = minimalReasoningProviderOptions(runtime);
  // `effectiveMax` is a VISIBLE-summary budget. On a reasoning model the
  // provider's max_tokens bounds thinking + answer together, so it must go
  // through the catalog-driven resolver (widened to the model's declared
  // ceiling) — never inlined. Session c2fda568be6b (2026-11-06 07:11:56Z on):
  // step-3.7-flash and step-5-preview both came back `finishReason=length
  // outputTokens=1536 budget=1536 textChars=0 reasoningChars≈6.0-6.5k` with
  // reasoning_effort=low already applied — the inlined 1536 was spent thinking.
  // The OAuth `unsupportedParams` veto (shouldDropParam) is honoured inside.
  const resolvedOutput = resolveMaxOutputTokensParam(runtime, effectiveMax);
  // Reasoning models may need extra hidden output to produce the visible
  // budget. Bound that headroom when authoritative host state is available.
  const outputLimit = visibleLimit === undefined ? Infinity : visibleLimit + 1024;
  const outputParam =
    resolvedOutput.maxOutputTokens === undefined
      ? resolvedOutput
      : { maxOutputTokens: Math.min(resolvedOutput.maxOutputTokens, outputLimit) };
  // The summarizer must fit its OWN window, which can be far smaller than the
  // main model's (same session: step-3.7-flash, 262,144-token window, was sent
  // 301k-334k tokens and refused with "maximum context length").
  const prompt = capSummarizerInput(promptParts.filter(Boolean).join("\n\n"), runtime.modelInfo?.contextWindow ?? 0);
  const attempt = (maxOutput: { maxOutputTokens?: number }) =>
    generateTextStreamed({
      model: runtime.model,
      system: SUMMARIZATION_SYSTEM_PROMPT,
      prompt,
      abortSignal: signal,
      maxRetries: 0,
      ...resolveTemperatureParam(runtime, 0.2),
      ...maxOutput,
      ...(providerOptions ? { providerOptions } : {}),
    });

  const first = await attempt(outputParam);
  let usage = readUsage(first);
  try {
    assertUsableCompactionSummary(modelId, first, usage.completionTokens, outputParam.maxOutputTokens);
    return { summary: first.text.trim(), usage };
  } catch (firstErr) {
    // Rethrown, not swallowed: assertUsableCompactionSummary already logged the
    // rejection; this only carries the billed tokens to the caller.
    const proposedWider =
      firstErr instanceof CompactionSummaryRejectedError && first.finishReason === "length"
        ? widerSummaryBudget(runtime.modelInfo, outputParam.maxOutputTokens)
        : null;
    const wider = proposedWider === null ? null : Math.min(proposedWider, outputLimit);
    if (wider === null || wider === outputParam.maxOutputTokens) {
      attachBilledCompactionUsage(firstErr, usage);
      throw firstErr;
    }
    // The budget ran out before any usable text: ask ONCE for MORE room, never
    // less (a smaller cap only guarantees the same empty result sooner).
    logger.warn("orchestrator", "[compaction] summary hit its output cap with no usable text; retrying once wider", {
      modelId,
      budget: outputParam.maxOutputTokens,
      retryBudget: wider,
      reasoningChars: first.reasoningText?.length ?? 0,
    });
    signal?.throwIfAborted();
    let second: Awaited<ReturnType<typeof attempt>>;
    try {
      second = await attempt({ maxOutputTokens: wider });
    } catch (retryErr) {
      // The provider threw on the retry: the first attempt was still billed.
      attachBilledCompactionUsage(retryErr, usage);
      throw retryErr;
    }
    usage = addUsage(usage, readUsage(second));
    try {
      assertUsableCompactionSummary(modelId, second, readUsage(second).completionTokens, wider);
    } catch (secondErr) {
      attachBilledCompactionUsage(secondErr, usage);
      throw secondErr;
    }
    return { summary: second.text.trim(), usage };
  }
}

/** Fraction of a model's window its compaction INPUT may occupy (the rest is output + framing). */
const SUMMARIZER_INPUT_WINDOW_FRACTION = 0.6;

/**
 * True when `text` cannot fit `contextWindowTokens` as compaction input. Cheap
 * exit first (BPE never yields more tokens than characters), so a short prompt
 * never pays for tokenization. Unknown window (0) = no bound known = false.
 */
export function exceedsModelInputBudget(text: string, contextWindowTokens: number): boolean {
  if (!(contextWindowTokens > 0)) return false;
  const budget = Math.floor(contextWindowTokens * SUMMARIZER_INPUT_WINDOW_FRACTION);
  if (text.length <= budget) return false;
  return countTokens(text) > budget;
}

/**
 * Bound the summarizer prompt to the summarizer model's own window: keep the
 * head (task setup, prior summary) and the tail (recent work, the summary
 * instructions — which are appended last) and mark the elided middle.
 */
export function capSummarizerInput(text: string, contextWindowTokens: number): string {
  if (!exceedsModelInputBudget(text, contextWindowTokens)) return text;
  const budgetTokens = Math.floor(contextWindowTokens * SUMMARIZER_INPUT_WINDOW_FRACTION);
  const tokens = countTokens(text);
  // Scale chars by the measured chars/token ratio, with 10% slack for the marker
  // and for the uneven density of the head vs the tail.
  const keepChars = Math.max(1, Math.floor(text.length * (budgetTokens / tokens) * 0.9));
  const headChars = Math.floor(keepChars * 0.4);
  const tailChars = keepChars - headChars;
  const elided = text.length - headChars - tailChars;
  logger.warn("orchestrator", "[compaction] summarizer input capped to the summarizer's context window", {
    contextWindow: contextWindowTokens,
    inputTokens: tokens,
    budgetTokens,
    elidedChars: elided,
  });
  return (
    `${text.slice(0, headChars)}\n\n[... ${elided} characters of the middle of the conversation elided to fit ` +
    `the summarizer's context window ...]\n\n${text.slice(text.length - tailChars)}`
  );
}

/**
 * The output budget for the ONE retry after a summary ran out of budget with no
 * usable text, or null when no wider budget exists (param not sent, or already
 * at the model's declared ceiling). Catalog-driven: the declared
 * `max_output_tokens` is the bound; an undeclared ceiling grows 4x.
 */
export function widerSummaryBudget(model: ModelInfo | undefined, current: number | undefined): number | null {
  if (current === undefined || !(current > 0)) return null;
  const ceiling = model?.maxOutputTokens;
  if (ceiling !== undefined && current >= ceiling) return null;
  const wider = current * 4;
  return ceiling !== undefined ? Math.min(wider, ceiling) : wider;
}

function emptyUsage(): CompactionUsage {
  return { promptTokens: 0, completionTokens: 0 };
}

function addUsage(a: CompactionUsage, b: CompactionUsage): CompactionUsage {
  const out: CompactionUsage = {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
  };
  const read = sumDefinedTokens([a.cacheReadTokens, b.cacheReadTokens]);
  const write = sumDefinedTokens([a.cacheWriteTokens, b.cacheWriteTokens]);
  if (read !== undefined) out.cacheReadTokens = read;
  if (write !== undefined) out.cacheWriteTokens = write;
  return out;
}

export async function generateCompactionSummary(
  modelId: string,
  preparation: PreparedCompaction,
  customInstructions?: string,
  signal?: AbortSignal,
  /** Prompt-cache affinity id (resolveModelRuntime `cacheSessionId`); metering unchanged. */
  cacheSessionId?: string,
): Promise<CompactionSummaryResult> {
  const { messagesToSummarize, turnPrefixMessages, isSplitTurn, previousSummary, settings, checkpointLedger } =
    preparation;

  if (checkpointLedger) {
    const guidance =
      "Write a historical checkpoint of durable decisions, completed work, paths and exact evidence IDs. " +
      "The host carries the current working set and worker state separately. Omit Current State and In Progress " +
      "sections and do not restate a worker's current status from this transcript.";
    const result = await summarizeConversation(
      modelId,
      [...messagesToSummarize, ...turnPrefixMessages],
      settings.reserveTokens,
      [guidance, customInstructions].filter(Boolean).join("\n"),
      previousSummary,
      undefined,
      signal,
      LEDGER_CHECKPOINT_MAX_TOKENS,
      cacheSessionId,
    );
    return { ...result, summary: reconcileCheckpointSummary(result.summary, checkpointLedger) };
  }

  if (isSplitTurn && turnPrefixMessages.length > 0) {
    // allSettled, not all: when one half fails, the OTHER half was still billed,
    // and that spend must reach the caller with the error (see
    // getBilledCompactionUsage) instead of vanishing with the dropped result.
    const settled = await Promise.allSettled([
      messagesToSummarize.length > 0
        ? summarizeConversation(
            modelId,
            messagesToSummarize,
            settings.reserveTokens,
            customInstructions,
            previousSummary,
            undefined,
            signal,
            undefined,
            cacheSessionId,
          )
        : Promise.resolve<CompactionSummaryResult>({ summary: previousSummary?.trim() || "", usage: emptyUsage() }),
      summarizeConversation(
        modelId,
        turnPrefixMessages,
        settings.reserveTokens,
        undefined,
        undefined,
        TURN_PREFIX_SUMMARIZATION_PROMPT,
        signal,
        undefined,
        cacheSessionId,
      ),
    ]);

    const failure = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failure) {
      let billed = emptyUsage();
      for (const s of settled) {
        billed = addUsage(billed, s.status === "fulfilled" ? s.value.usage : getBilledCompactionUsage(s.reason));
      }
      attachBilledCompactionUsage(failure.reason, billed);
      throw failure.reason;
    }
    const [historyResult, prefixResult] = settled.map(
      (s) => (s as PromiseFulfilledResult<CompactionSummaryResult>).value,
    ) as [CompactionSummaryResult, CompactionSummaryResult];

    const usage = addUsage(historyResult.usage, prefixResult.usage);
    if (historyResult.summary && prefixResult.summary) {
      return { summary: `${historyResult.summary}\n\n---\n\n${prefixResult.summary}`, usage };
    }
    return { summary: (historyResult.summary || prefixResult.summary).trim(), usage };
  }

  return summarizeConversation(
    modelId,
    messagesToSummarize,
    settings.reserveTokens,
    customInstructions,
    previousSummary,
    undefined,
    signal,
    undefined,
    cacheSessionId,
  );
}
