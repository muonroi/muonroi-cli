/**
 * One job: name the late-bound reads of a CompactionRunner that the compaction modules share
 * (types only).
 *
 * CompactionRunner implements this view: each member reads or calls the CompactionRunnerHost at use
 * time, so the moved compactForContext phases see a test-time Agent field swap or a `vi.spyOn` on
 * an Agent method (getContextProtection, getCompactionSettings, fireHook, recordUsage,
 * delegations.*) exactly as the unsplit method did. Never spread or capture it.
 */

import type { BashTool } from "../tools/bash";
import type { SessionInfo } from "../types/index";
import type { CompactionRunnerHost } from "./compaction-runner.js";
import type { ConversationState } from "./conversation-state.js";
import type { DelegationLedgerEntry } from "./delegations";

export interface CompactionView {
  readonly session: SessionInfo | null;
  readonly conversation: ConversationState;
  readonly bash: BashTool;
  readonly modelId: string;
  readonly _pinnedSeqs: Set<number>;
  /** This compaction's 1-based number: completed compactions + 1, read at use time. */
  readonly compactionIteration: number;
  recordUsage(...args: Parameters<CompactionRunnerHost["recordUsage"]>): void;
  getPromptCacheSessionId(): string | undefined;
  fireHook(...args: Parameters<CompactionRunnerHost["fireHook"]>): ReturnType<CompactionRunnerHost["fireHook"]>;
  getContextProtection(): ReturnType<CompactionRunnerHost["getContextProtection"]>;
  /** The live delegation ledger, or [] off the main session / on a registry fault (never throws). */
  loadCompactionDelegations(): Promise<DelegationLedgerEntry[]>;
}
