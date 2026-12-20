/**
 * src/orchestrator/subagent-compactor-stub.ts
 *
 * Rewrite an older tool-result message into its stub or receipt (persisting the full content for
 * retrieve_tool_result), recognise stubs already written, and report which results lost content.
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports isCompactedToolOutput for its existing importers.
 */

import type { ModelMessage } from "ai";
import { readEEContextReceipt } from "../ee/native-context.js";
import { logger } from "../utils/logger.js";
import { isHighValueToolResult, previewMatchesFocus } from "./subagent-compactor-keep.js";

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
export function isToolResultMessage(msg: ModelMessage): boolean {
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

export function isStubbedToolResult(msg: ModelMessage): boolean {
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

export function rewriteOlderToolMessage(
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
 * Tell the caller which tool results this pass removed from the model's view,
 * so a layer that still references them (the cross-turn dedup ledger) can stop
 * pointing at payloads the model can no longer read. Fail-open: a throwing
 * consumer must not take down a compaction pass.
 */
export function reportElidedToolResults(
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
