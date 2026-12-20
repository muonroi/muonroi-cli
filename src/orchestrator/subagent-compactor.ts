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
 */

import type { ModelMessage } from "ai";
import { readEEContextReceipt } from "../ee/native-context.js";
import { logger } from "../utils/logger.js";
import { stripAssistantToolCallArgs } from "./subagent-compactor-args.js";
import {
  cumulativeMessageChars,
  findKeepFromIndex,
  messageChars,
  sliceMessageHistory,
} from "./subagent-compactor-history.js";
import {
  extractFocusTerms,
  FOCUS_NOTE_MAX_CHARS,
  isHighValueToolResult,
  previewMatchesFocus,
} from "./subagent-compactor-keep.js";
import { stripAssistantReasoning } from "./subagent-compactor-reasoning.js";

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

export interface SubAgentCompactorOptions {
  /** Cumulative message-content char count above which compaction kicks in. */
  thresholdChars?: number;
  /** Number of trailing tool turns kept verbatim. */
  keepLastTurns?: number;
  /** First-N chars of the elided tool output preserved in the stub. */
  outputPreviewChars?: number;
  /**
   * Label embedded in the stub text. Default "sub-agent" (B3 path). Set to
   * "top-level" when the top-level orchestrator loop reuses this compactor
   * (B4). The label is read by the LLM, not by code — it just helps the
   * model understand which loop elided the content.
   */
  label?: string;
  /**
   * F2 — envelope chars OUTSIDE the messages array that still count toward
   * the model's billed input on every step (system prompt + tools schema).
   * The threshold check uses `messagesChars + envelopeChars` so compaction
   * fires when true prompt size exceeds the limit, not just messages[].
   */
  envelopeChars?: number;
  /**
   * G1 — model context window in TOKENS. When provided, the compactor
   * ignores `thresholdChars` and fires when estimated tokens
   * (`(messagesChars + envelopeChars) / CHARS_PER_TOKEN`) exceed
   * `contextWindow * contextFillRatio`. Better than a fixed char threshold
   * because models with different windows (8K vs 128K vs 1M) need
   * proportional caps.
   */
  contextWindowTokens?: number;
  /**
   * G1 — fraction of contextWindow at which compaction kicks in. Default
   * 0.5 — compact once half the window is consumed by prompt. Ignored if
   * `contextWindowTokens` is not set.
   */
  contextFillRatio?: number;
  /**
   * Idea 3 (KEEP_TOOL_IDS lighter veto): explicit list of toolCallIds to keep
   * verbatim this step (from agent emitting "KEEP_TOOL_IDS: id1,id2" in reasoning).
   * These bypass age-based elision even if older than keepLastTurns.
   */
  keepToolIds?: string[];
  /**
   * Idea 4: optional side-effect hook called for tool results we are about to
   * stub (full raw content available here). Fire-and-forget EE persist under
   * source:"tool-artifact" so layer3/ee.query can later fetch "full tool result id=xxx".
   */
  persistArtifact?: (
    toolCallId: string,
    toolName: string,
    fullContent: string,
    reason: string,
    summary?: string,
  ) => void;
  /**
   * Strip reasoning without provider replay metadata from assistant turns
   * older than keepLastTurns.
   */
  stripOldReasoning?: boolean;
  /**
   * O2 — max cumulative chars of the verbatim tail (the last keepLastTurns
   * turns). The G2 shrink is FILL-ratio based, so on a large-context model a
   * read-heavy tail (five 8-30k tool results) stays verbatim at only ~50%
   * fill — pinning every tool round at 60-80k input (measured: July-8 message
   * calls, 83 in the 60-80k bucket = 44% of message-fresh). When set, keepLast
   * is reduced further (floor 2) until the kept tail fits this budget,
   * regardless of fill ratio. High-value results (isHighValueToolResult) are
   * still kept verbatim independently, so only bulk dumps get stubbed.
   * Undefined = off (sub-agent path unchanged).
   */
  tailBudgetChars?: number;
  /**
   * C1 — the preservation focus the MAIN-CONTEXT agent stated (the `focus`
   * argument of the `compact` tool, src/tools/builtin-turn-control.ts). Before this the
   * agent's answer was consumed at tool-engine.ts:2218 and dropped: it could
   * say HOW to compact and nothing read it.
   *
   * Two truthful, non-fuzzy effects, both deterministic:
   *   1. Protection — a tool result whose preview contains one of the focus's
   *      concrete terms (exact, case-insensitive substring containment; see
   *      `extractFocusTerms`) is kept verbatim instead of stubbed.
   *   2. Visibility — every stub written in this pass names the focus, so the
   *      model reading a stub can see what it asked to keep and whether this
   *      particular result matched.
   * Capped at FOCUS_NOTE_MAX_CHARS so a long focus cannot inflate the prompt.
   */
  focusNote?: string;
  /**
   * Reports every tool result this pass removed from the model's view — stubbed
   * by `rewriteOlderToolMessage`, or dropped outright by `sliceMessageHistory`.
   *
   * Exists because this compaction is INVISIBLE to tools: it runs in
   * `prepareStep`, so only the provider sees the rewritten array while tool
   * execute() is handed the array from before it. The dedup layers therefore
   * cannot detect the loss by inspecting `ToolCallOptions.messages`; they have
   * to be told, or they go on pointing at payloads the model can no longer read
   * (measured: nine identical bash calls, all answered with a dead pointer).
   * The evidence for that SDK behaviour — and the probe that re-checks it after
   * an upgrade — lives once in `tool-result-visibility.ts`; do not restate it.
   *
   * The set is derived by diffing input against output, not emitted per elision
   * site, so a future elision path cannot forget to report. Called on every
   * compacting pass with the same ids — consumers must be idempotent.
   */
  onElide?: (toolCallIds: string[]) => void;
  /**
   * Ceiling pressure — stub EVERY older tool result, ignoring the keep-verbatim
   * preferences (isHighValueToolResult, keepToolIds, focus terms). Those are
   * preferences; the hard input ceiling is not. Set only by
   * `fitSubAgentMessagesToCeiling`. Full content is still handed to
   * `persistArtifact`, so retrieve_tool_result can rehydrate it.
   */
  forceElide?: boolean;
  /**
   * Under ceiling pressure, also strip reasoning without replay metadata from
   * assistant messages inside the kept tail. `"all"` includes the most recent
   * assistant message. Set only by `fitSubAgentMessagesToCeiling`.
   */
  stripTailReasoning?: boolean | "all";
}

/** O2 — floor for the tail-budget keepLast shrink; never break the live step's
 * assistant↔tool pairing (that needs at least the current turn). */
const TAIL_BUDGET_MIN_KEEP = 2;

/**
 * G1 — coarse char→token conversion. The real ratio is provider/tokenizer
 * specific (cl100k ≈ 3.5-4 chars/token for English code-heavy content, more
 * for non-English). 4 is the conservative middle ground; over-estimating
 * tokens means we compact slightly earlier, which is the safe direction.
 */
export const CHARS_PER_TOKEN = 4;

/**
 * G2 — the fill ratio at which `computeDynamicParams` FIRST judges the context
 * window to be tightening and starts shrinking the verbatim keep window. Below
 * it the compactor still considers its default keep window safe, which is
 * exactly the property the C3 compaction consult needs before it is allowed to
 * defer a compaction by one step.
 */
export const G2_FIRST_ESCALATION_FILL = 0.6;

export const SUBAGENT_COMPACT_DEFAULT_THRESHOLD = 80_000;
export const SUBAGENT_COMPACT_DEFAULT_KEEP_LAST = 3;
const DEFAULT_OUTPUT_PREVIEW_CHARS = 200;
const DEFAULT_LABEL = "sub-agent";

interface ResolvedOpts {
  thresholdChars: number;
  keepLastTurns: number;
  outputPreviewChars: number;
  label: string;
  envelopeChars: number;
  contextWindowTokens: number;
  contextFillRatio: number;
  keepToolIds: Set<string>;
  persistArtifact?: (
    toolCallId: string,
    toolName: string,
    fullContent: string,
    reason: string,
    summary?: string,
  ) => void;
  stripOldReasoning: boolean;
  tailBudgetChars: number;
  focusNote: string | null;
  focusTerms: string[];
  onElide?: (toolCallIds: string[]) => void;
  forceElide: boolean;
  stripTailReasoning: boolean | "all";
}

function resolveOpts(o: SubAgentCompactorOptions | undefined): ResolvedOpts {
  const keepIds = new Set((o?.keepToolIds || []).map((s) => String(s).trim()).filter(Boolean));
  const rawFocus = typeof o?.focusNote === "string" ? o.focusNote.trim().replace(/\s+/g, " ") : "";
  const focus = rawFocus.length > 0 ? rawFocus.slice(0, FOCUS_NOTE_MAX_CHARS) : null;
  return {
    thresholdChars: o?.thresholdChars ?? SUBAGENT_COMPACT_DEFAULT_THRESHOLD,
    keepLastTurns: Math.max(0, o?.keepLastTurns ?? SUBAGENT_COMPACT_DEFAULT_KEEP_LAST),
    outputPreviewChars: o?.outputPreviewChars ?? DEFAULT_OUTPUT_PREVIEW_CHARS,
    label: o?.label ?? DEFAULT_LABEL,
    envelopeChars: Math.max(0, o?.envelopeChars ?? 0),
    contextWindowTokens: Math.max(0, o?.contextWindowTokens ?? 0),
    contextFillRatio: Math.min(0.95, Math.max(0.1, o?.contextFillRatio ?? 0.5)),
    keepToolIds: keepIds,
    persistArtifact: o?.persistArtifact,
    stripOldReasoning: o?.stripOldReasoning ?? false,
    tailBudgetChars: Math.max(0, o?.tailBudgetChars ?? 0),
    focusNote: focus,
    focusTerms: extractFocusTerms(focus),
    onElide: o?.onElide,
    forceElide: o?.forceElide === true,
    stripTailReasoning: o?.stripTailReasoning === "all" ? "all" : o?.stripTailReasoning === true,
  };
}

/**
 * O2 — given the fill-ratio-derived keepLast, shrink it further so the kept
 * verbatim tail (the last N tool turns) fits `tailBudgetChars`. Walks keepLast
 * down from its input value, measuring the actual chars of the tail each step,
 * and stops at the first count that fits (or the TAIL_BUDGET_MIN_KEEP floor).
 * Off (returns keepLast unchanged) when tailBudgetChars <= 0.
 */
function shrinkKeepLastToTailBudget(
  messages: ReadonlyArray<ModelMessage>,
  keepLast: number,
  tailBudgetChars: number,
): number {
  if (tailBudgetChars <= 0 || keepLast <= TAIL_BUDGET_MIN_KEEP) return keepLast;
  let k = keepLast;
  while (k > TAIL_BUDGET_MIN_KEEP) {
    const keepFrom = findKeepFromIndex(messages, k);
    let tailChars = 0;
    for (let i = keepFrom; i < messages.length; i++) tailChars += messageChars(messages[i]!);
    if (tailChars <= tailBudgetChars) return k;
    k -= 1;
  }
  return TAIL_BUDGET_MIN_KEEP;
}

/**
 * G1 + G2 — compute effective threshold (chars) and dynamic keepLastTurns
 * based on context-window utilization. When the prompt approaches the
 * window ceiling we want compaction to fire EARLIER and trim the keep
 * window AGGRESSIVELY so the next round has room to grow.
 */
function computeDynamicParams(
  promptChars: number,
  opts: ResolvedOpts,
): { effectiveThresholdChars: number; effectiveKeepLastTurns: number; ctxFill: number } {
  const { thresholdChars, keepLastTurns, contextWindowTokens, contextFillRatio } = opts;

  if (contextWindowTokens <= 0) {
    return {
      effectiveThresholdChars: thresholdChars,
      effectiveKeepLastTurns: keepLastTurns,
      ctxFill: 0,
    };
  }

  // G1 — token-aware threshold. Convert window×ratio (tokens) to chars
  // budget, then pick the SMALLER of (env char threshold) and (window
  // budget) so users opting into a tight env override still wins.
  const tokenThresholdChars = contextWindowTokens * contextFillRatio * CHARS_PER_TOKEN;
  const effectiveThresholdChars = Math.min(thresholdChars, tokenThresholdChars);

  // G2 — dynamic keepLastTurns. Below 60% fill, keep default. Between 60-80%
  // halve it (or floor at 2). Above 80%, drop to 1. Floor never goes to 0
  // because that would break the assistant↔tool pairing for the live step.
  const promptTokensEst = promptChars / CHARS_PER_TOKEN;
  const ctxFill = contextWindowTokens > 0 ? promptTokensEst / contextWindowTokens : 0;
  let effectiveKeepLastTurns = keepLastTurns;
  if (ctxFill >= 0.8) effectiveKeepLastTurns = 1;
  else if (ctxFill >= G2_FIRST_ESCALATION_FILL) effectiveKeepLastTurns = Math.max(2, Math.floor(keepLastTurns / 2));

  return { effectiveThresholdChars, effectiveKeepLastTurns, ctxFill };
}

/**
 * Read the textual value out of a `ToolResultPart.output`. Different output
 * shapes (text / json / error-text / execution-denied) all collapse to a
 * single best-effort string for the preview stub.
 */
function extractOutputPreview(output: unknown): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output;
  if (typeof output !== "object") return String(output);
  const o = output as Record<string, unknown>;
  if (typeof o.value === "string") return o.value;
  try {
    return JSON.stringify(o.value ?? o);
  } catch {
    return String(o);
  }
}

/** True iff the message has at least one tool-result part. */
function isToolResultMessage(msg: ModelMessage): boolean {
  if (msg.role !== "tool") return false;
  if (typeof msg.content === "string") return false;
  if (!Array.isArray(msg.content)) return false;
  for (const part of msg.content as ReadonlyArray<{ type: string }>) {
    if (part.type === "tool-result") return true;
  }
  return false;
}

interface ToolResultPartLike {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: unknown;
  providerOptions?: unknown;
}

/**
 * F1 + G3 — detect a tool-result whose output is already an elided form:
 *   - F1 compactor stub: "earlier tool_result for tool=X ... elided by ..."
 *   - F4 sub-agent dup marker: "[dup of call #N — reuse it]"
 *   - G3 cross-turn dedup marker: "[dup of <tool> from turn <N> — reuse]"
 * Used for super-stubbing: re-shrinks the already-elided content down to a
 * minimal "[elided <tool>]" form so repeated compaction rounds keep
 * extracting space.
 */
const STUB_RE = /elided by (sub-agent|top-level) compactor|\[dup of /;

/** Recognize compacted output envelopes without matching prose that merely mentions them. */
export function isCompactedToolOutput(output: unknown): boolean {
  const value = output && typeof output === "object" && "value" in output ? output.value : output;
  return (
    typeof value === "string" &&
    /^\[(?:earlier tool_result for tool=|elided [^\]\r\n]+\]|dup of |Delegation handoff receipt;)/.test(value)
  );
}

function isStubbedToolResult(msg: ModelMessage): boolean {
  if (msg.role !== "tool" || !Array.isArray(msg.content)) return false;
  for (const part of msg.content as ReadonlyArray<Record<string, unknown>>) {
    if (part.type !== "tool-result") continue;
    const out = (part as { output?: unknown }).output as Record<string, unknown> | undefined;
    const v = (out?.value ?? out) as unknown;
    if (typeof v === "string" && STUB_RE.test(v)) return true;
  }
  return false;
}

/**
 * toolCallIds whose result is present AND still carries real content (i.e. is
 * not itself an elision marker). Diffing this between the compactor's input and
 * output yields exactly what the model lost on this pass, with no per-site
 * bookkeeping to keep in sync.
 */
function collectLiveToolResultIds(messages: ReadonlyArray<ModelMessage>): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "tool" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content as ReadonlyArray<Record<string, unknown>>) {
      if (part?.type !== "tool-result") continue;
      const id = typeof part.toolCallId === "string" ? part.toolCallId : "";
      if (!id) continue;
      const out = part.output as Record<string, unknown> | undefined;
      const value = (out?.value ?? out) as unknown;
      if (typeof value === "string" && STUB_RE.test(value)) continue;
      ids.add(id);
    }
  }
  return ids;
}

function generateShortSummary(toolName: string, content: string): string {
  if (content.length < 500) return `${toolName}: ${content.length} chars`;
  const clean = content.trim().replace(/\s+/g, " ");
  if (!clean) return `Empty ${toolName} output`;

  const fileMatch = content.match(/File Path: `file:\/\/\/(.+?)`/);
  if (fileMatch) {
    const parts = fileMatch[1].split(/[/\\]/);
    const filename = parts[parts.length - 1];
    return `Read ${filename} (${clean.length} chars)`;
  }

  const grepMatch = content.match(/"LineContent"/);
  if (grepMatch) {
    try {
      const lines = content.trim().split("\n");
      let count = 0;
      for (const line of lines) {
        if (line.includes(`"LineContent"`)) count++;
      }
      return `Grep found ${count} matches`;
    } catch {
      // fallback
    }
  }

  const excerpt = clean.slice(0, 60);
  return `${toolName}: ${excerpt}${clean.length > 60 ? "..." : ""}`;
}

function rewriteOlderToolMessage(
  msg: ModelMessage,
  previewChars: number,
  label: string,
  keepToolIds: Set<string>,
  persistArtifact?: (
    toolCallId: string,
    toolName: string,
    fullContent: string,
    reason: string,
    summary?: string,
  ) => void,
  focusNote?: string | null,
  focusTerms: readonly string[] = [],
  force = false,
): ModelMessage {
  if (!isToolResultMessage(msg) || !Array.isArray(msg.content)) return msg;
  const rewritten = (msg.content as ReadonlyArray<Record<string, unknown>>).map((part) => {
    if (part.type !== "tool-result") return part;
    const tr = part as unknown as ToolResultPartLike;
    const rawPreview = extractOutputPreview(tr.output);
    const fullLen = rawPreview.length;
    const toolCallId = tr.toolCallId;
    // Keep the task-owned scope pointer, not an unbounded recalled lesson.
    if (tr.toolName === "ee_query" && readEEContextReceipt(rawPreview)) {
      const header = rawPreview.split("\n", 1)[0]!;
      if (fullLen <= 3000) return part;
      try {
        persistArtifact?.(toolCallId, tr.toolName, rawPreview, "native-ee-context");
      } catch (error) {
        logger.file("warn", "ee", "EE recall artifact retention failed", {
          toolCallId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return {
        ...part,
        output: {
          type: "text",
          value: `${header}\n[Earlier EE lessons omitted; retrieve_tool_result(tool_call_id=${JSON.stringify(toolCallId)}) for the full result.]`,
        },
      };
    }
    // Bounded task-stage/handoff receipts are the durable resume pointer, not raw logs.
    if (tr.toolName === "context_load" && fullLen <= 3000 && rawPreview.includes('"kind":"task-context/v1"'))
      return part;
    if (tr.toolName === "context_load" && fullLen <= 10000 && rawPreview.includes('"kind":"working-context/v1"'))
      return part;
    // Idea 1 + 3: high-value or explicit KEEP_TOOL_IDS → keep verbatim (no stub).
    // Under ceiling pressure (`force`) these preferences yield: the result is
    // stubbed and its full content persisted for retrieve_tool_result.
    if (!force && isHighValueToolResult(tr.toolName, rawPreview, keepToolIds, toolCallId)) {
      return part; // preserve full original output
    }
    if (tr.toolName === "delegation_read") {
      let retained = false;
      try {
        persistArtifact?.(
          toolCallId,
          tr.toolName,
          rawPreview,
          "delegation-log-compacted",
          "Worker result with durable references",
        );
        retained = persistArtifact !== undefined;
      } catch (err) {
        console.error(
          `[compactor] Failed to retain delegation artifact ${toolCallId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const receipt =
        `[Delegation handoff receipt; ${retained ? "long log retained outside context" : "Artifact retention unconfirmed; retry delegation_read with the jobId below"}]\n${rawPreview.slice(0, 3_000)}\n` +
        (retained
          ? `[Full evidence: retrieve_tool_result(tool_call_id="${toolCallId}"); preserve jobId/resultVersion when acknowledging.]\n`
          : "") +
        rawPreview.slice(-800);
      return { ...part, output: { type: "text", value: receipt } };
    }
    // C1 — the main-context agent named this content as must-survive. Exact
    // substring containment only (see extractFocusTerms): keep it verbatim.
    if (!force && (previewMatchesFocus(rawPreview, focusTerms) || previewMatchesFocus(tr.toolName, focusTerms))) {
      return part;
    }
    const preview = rawPreview.slice(0, previewChars).replace(/\s+/g, " ").trim();
    // C1 — name the agent's own focus in the stub so the model reading it knows
    // what it asked to keep and can see this result did not match.
    const focusSuffix = focusNote ? `; agent focus (kept verbatim where matched): ${focusNote}` : "";
    const stub = `[earlier tool_result for tool=${tr.toolName} (id=${tr.toolCallId}) — ${fullLen} chars elided by ${label} compactor; output: ${preview}${focusSuffix}]`;
    const summary = generateShortSummary(tr.toolName, rawPreview);
    // Idea 4: for the ones we actually elide, give caller a chance to persist full raw to EE for later on-demand fetch.
    if (persistArtifact && fullLen > 200) {
      try {
        persistArtifact(toolCallId, tr.toolName, rawPreview, "elided-by-compactor", summary);
      } catch (err) {
        // Fail-open: the stub still goes out; only rehydration of this id is lost.
        logger.file("warn", "orchestrator", "Compactor artifact persist failed", {
          toolCallId,
          toolName: tr.toolName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      type: "tool-result",
      toolCallId: tr.toolCallId,
      toolName: tr.toolName,
      output: { type: "text", value: stub },
    } as Record<string, unknown>;
  });
  // ModelMessage union narrowing: cast through unknown to satisfy TS without
  // dragging in the full provider-utils type graph at this layer.
  return { ...msg, content: rewritten } as unknown as ModelMessage;
}

/**
 * C3 — pure, read-only prediction of what `compactSubAgentMessages` WOULD do to
 * this exact input with these exact options. It mirrors the real gate (same
 * resolveOpts → computeDynamicParams → slice → tail-budget shrink →
 * findKeepFromIndex chain) so the compaction consult can decide whether an
 * automatic compaction is imminent WITHOUT performing one.
 *
 * `ctxFill` is 0 when the model's context window is unknown — callers must
 * treat that as "no headroom information", never as "plenty of headroom".
 */
export interface CompactionPressure {
  /** messages chars + envelope chars — the quantity the compactor thresholds on. */
  totalChars: number;
  /** Effective threshold after the G1 token-aware min(). */
  thresholdChars: number;
  /** Estimated prompt tokens (totalChars / CHARS_PER_TOKEN). */
  estPromptTokens: number;
  /** estPromptTokens / contextWindowTokens, or 0 when the window is unknown. */
  ctxFill: number;
  /** True when a call to compactSubAgentMessages with these opts would elide. */
  wouldCompact: boolean;
}

export function estimateCompactionPressure(
  messages: ReadonlyArray<ModelMessage>,
  opts: SubAgentCompactorOptions = {},
): CompactionPressure {
  const resolved = resolveOpts(opts);
  const totalChars = cumulativeMessageChars(messages) + resolved.envelopeChars;
  const estPromptTokens = totalChars / CHARS_PER_TOKEN;
  const { effectiveThresholdChars, effectiveKeepLastTurns, ctxFill } = computeDynamicParams(totalChars, resolved);

  if (totalChars < effectiveThresholdChars) {
    return { totalChars, thresholdChars: effectiveThresholdChars, estPromptTokens, ctxFill, wouldCompact: false };
  }
  const processed = messages.length > 30 ? sliceMessageHistory(messages, 30) : messages;
  const budgetedKeepLast = shrinkKeepLastToTailBudget(processed, effectiveKeepLastTurns, resolved.tailBudgetChars);
  const keepFrom = findKeepFromIndex(processed, budgetedKeepLast);
  return {
    totalChars,
    thresholdChars: effectiveThresholdChars,
    estPromptTokens,
    ctxFill,
    wouldCompact: keepFrom > 0,
  };
}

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

/**
 * Tell the caller which tool results this pass removed from the model's view,
 * so a layer that still references them (the cross-turn dedup ledger) can stop
 * pointing at payloads the model can no longer read. Fail-open: a throwing
 * consumer must not take down a compaction pass.
 */
function reportElidedToolResults(
  before: ReadonlyArray<ModelMessage>,
  after: ReadonlyArray<ModelMessage>,
  onElide: ((toolCallIds: string[]) => void) | undefined,
): void {
  if (!onElide) return;
  try {
    const survived = collectLiveToolResultIds(after);
    const lost: string[] = [];
    for (const id of collectLiveToolResultIds(before)) {
      if (!survived.has(id)) lost.push(id);
    }
    if (lost.length > 0) onElide(lost);
  } catch (err) {
    console.error(`[subagent-compactor] onElide notification failed: ${(err as Error)?.message}`, {
      stack: (err as Error)?.stack?.split("\n").slice(0, 3),
    });
  }
}
