/**
 * One job: decide how much recent history compaction keeps for this session (window size,
 * compactions so far, sub-session) and what it must never drop (pinned messages, system notes,
 * jobs main has not acknowledged). Moved from orchestrator.ts (Agent split phase 4).
 */

import type { SessionInfo } from "../types/index";
import { logger } from "../utils/logger.js";
import {
  type CompactionSettings,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_RESERVE_TOKENS,
  isCompactionSummaryMessage,
} from "./compaction";
import type { CompactionRunner } from "./compaction-runner.js";
import type { ConversationState } from "./conversation-state.js";
import type { DelegationManager } from "./delegations";
import type { ContextProtection } from "./working-context.js";

/** What the settings read on the Agent, at call time. */
export interface CompactionSettingsHost {
  readonly compaction: CompactionRunner;
  readonly session: SessionInfo | null;
  readonly maxTokens: number;
  readonly delegations: DelegationManager;
  readonly conversation: ConversationState;
  readonly _pinnedSeqs: Set<number>;
}

export function getCompactionSettings(host: CompactionSettingsHost, contextWindow?: number): CompactionSettings {
  let keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS;

  // For models with very large context windows, keep more recent tokens
  if (contextWindow && contextWindow > 200_000) {
    keepRecentTokens = Math.min(100_000, Math.max(20_000, Math.floor(contextWindow * 0.1)));
  }

  // For long sessions, reduce keepRecentTokens slightly to slow context growth
  // (0.85 instead of old 0.75 — session bf58d0f46b51 showed 0.75 created a
  // tight compact-loop: keep 15K → add 50K tool results → re-compact immediately).
  if (host.compaction.getCompactionStats().count >= 2) {
    keepRecentTokens = Math.floor(keepRecentTokens * 0.85);
  }

  // For sub-sessions, reduce keepRecentTokens to 8000 to keep active history light
  try {
    if (host.session) {
      const { getDatabase } = require("../storage/db.js");
      const db = getDatabase();
      const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(host.session.id) as
        | { parent_session_id: string | null }
        | undefined;
      if (row?.parent_session_id) {
        keepRecentTokens = 8000;
      }
    }
  } catch (err) {
    // Sub-session lookup failed: keep the default keepRecentTokens. Debug —
    // this runs on every compaction-settings read.
    logger.debug("orchestrator", "getCompactionSettings: sub-session lookup failed", {
      sessionId: host.session?.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    reserveTokens: Math.max(host.maxTokens, DEFAULT_RESERVE_TOKENS),
    keepRecentTokens,
  };
}

export async function getContextProtection(host: CompactionSettingsHost): Promise<ContextProtection> {
  const { WORKING_CONTEXT_TAG } = await import("./working-context.js");
  const jobs = await host.delegations.list();
  const seqs = host.conversation.seqs();
  return {
    pinned: host.conversation
      .view()
      .filter(
        (m, i) =>
          (seqs[i] !== null && host._pinnedSeqs.has(seqs[i]!)) ||
          (m.role === "system" &&
            !isCompactionSummaryMessage(m) &&
            !(typeof m.content === "string" && m.content.startsWith(`${WORKING_CONTEXT_TAG}\n`))),
      ),
    pendingJobIds: jobs
      .filter((j) => j.status === "running" || !j.resultVersion || j.deliveryStatus !== "acknowledged")
      .map((j) => j.id),
  };
}
