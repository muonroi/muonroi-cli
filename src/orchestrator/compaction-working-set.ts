/**
 * One job: build the history a compaction reads — the working-set projection of the live view plus
 * the newest working-set receipt — and take the pruning-only exit when pruning alone keeps the
 * history under the compaction threshold (moved from CompactionRunner.compactForContext).
 *
 * The protection lookup is awaited BEFORE the source is set, so the projection reads the
 * conversation as it is after that await.
 */

import type { ModelMessage } from "ai";
import { logInteraction } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import { type CompactionSettings, estimateConversationTokens, shouldCompactContext } from "./compaction";
import type { CompactionView } from "./compaction-view.js";
import type { WorkingContext } from "./working-context.js";

/** The pruning-only exit (`compacted` is compactForContext's result), or the history to compact. */
export type CompactionSource =
  | { readonly exit: true; readonly compacted: boolean }
  | {
      readonly exit: false;
      readonly working: WorkingContext;
      readonly pruningEnabled: boolean;
      readonly workingReceipt: ModelMessage | null;
      readonly sourceMessages: readonly ModelMessage[];
      readonly isWorkingContextReceiptMessage: (m: ModelMessage) => boolean;
    };

/** Project the live view for compaction; the caller has already checked `view.session`. */
export async function projectCompactionSource(
  view: CompactionView,
  system: string,
  contextWindow: number,
  settings: CompactionSettings,
  force: boolean,
): Promise<CompactionSource> {
  const { WorkingContext, WORKING_CONTEXT_TAG, retainWorkingContext } = await import("./working-context.js");
  const isWorkingContextReceiptMessage = (m: ModelMessage): boolean =>
    m.role === "system" && typeof m.content === "string" && m.content.startsWith(`${WORKING_CONTEXT_TAG}\n`);
  const working = new WorkingContext(view.session!.id, view.bash.getCwd(), view.conversation.view());
  try {
    working.setProtection(await view.getContextProtection());
  } catch (err) {
    logger.file("warn", "orchestrator", "Compaction pruning protections unavailable", { error: String(err) });
    working.setProtection({ unavailable: true });
  }
  // The protection lookup above awaited: read the conversation as it is now.
  working.setSource(view.conversation.view());
  const pruningEnabled = process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0" && working.active();
  const projectedHistory = pruningEnabled ? working.project(view.conversation.view()) : view.conversation.view();
  const workingReceipt =
    process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0"
      ? retainWorkingContext(view.conversation.view(), view.session!.id, view.bash.getCwd())
      : null;
  const sourceMessages = workingReceipt ? [workingReceipt, ...projectedHistory] : projectedHistory;
  // A final prepared request also includes tool schemas and output reserve.
  // Its explicit overflow retry must not be vetoed by this history-only check.
  if (
    (pruningEnabled || contextWindow > 200_000) &&
    !force &&
    !shouldCompactContext(estimateConversationTokens(system, sourceMessages), contextWindow, settings)
  ) {
    const measurements = working.measurements();
    if (measurements.contextPrunedChars > 0)
      logInteraction(view.session!.id, "compaction", {
        eventSubtype: "context_pruning",
        data: { ...measurements, mode: "working-set", canonicalHistoryUnchanged: true, summaryCalls: 0 },
      });
    return { exit: true, compacted: measurements.contextPrunedChars > 0 };
  }
  return { exit: false, working, pruningEnabled, workingReceipt, sourceMessages, isWorkingContextReceiptMessage };
}
