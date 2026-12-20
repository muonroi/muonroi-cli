/**
 * src/orchestrator/compaction-checkpoint-ledger.ts
 *
 * Keep host-authoritative facts authoritative in a checkpoint: reconcile a generated summary with
 * the host ledgers (header, status sections, bounded size, preserved blocks), and carry the first
 * genuine user request verbatim beside it.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports these names for its existing importers.
 */

import type { ModelMessage } from "ai";
import { extractPreservedBlocks, PRESERVE_CLOSE, PRESERVE_OPEN } from "../flow/compaction/preserve.js";
import { extractUserContent } from "./compaction-transcript-text.js";
import { countTokens } from "./token-counter.js";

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
