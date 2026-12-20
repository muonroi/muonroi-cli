/**
 * One job: end the current session (SessionEnd hook, transcript extract on /clear) and start a
 * fresh one with every session-scoped accumulator zeroed, reusing an untouched empty session
 * instead of orphaning a twin row. Moved from orchestrator.ts (Agent split phase 4); the
 * accumulators stay Agent fields, reset through the host.
 */

import { extractSession } from "../ee/extract-session.js";
import { emitTranscriptToDisk } from "../ee/transcript-emit.js";
import type { executeEventHooks } from "../hooks/index";
import type { SessionEndHookInput } from "../hooks/types";
import { statusBarStore } from "../state/status-bar-store.js";
import { SessionStore } from "../storage/index.js";
import type { BashTool } from "../tools/bash";
import type { AgentMode, SessionInfo, SessionSnapshot, WorkspaceInfo } from "../types/index";
import { logger } from "../utils/logger.js";
import type { CompactionRunner } from "./compaction-runner.js";
import type { ConversationState } from "./conversation-state.js";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import type { ReadPathBudget } from "./read-path-budget.js";
import { resetSessionCost } from "./session-cost.js";

/** The Agent's session-scoped state, read and reset at call time. */
export interface SessionResetHost {
  sessionStartHookFired: boolean;
  session: SessionInfo | null;
  sessionStore: SessionStore | null;
  workspace: WorkspaceInfo | null;
  _lastTurnToolChars: number;
  _turnLoadOrdinal: number;
  /** The approved plan injected into the system prompt; it belongs to one session. */
  planContext: string | null;
  readonly ownsSessionCost: boolean;
  readonly compaction: CompactionRunner;
  readonly _pinnedSeqs: Set<number>;
  readonly _priorWarningIdsInSession: Set<string>;
  readonly _sessionEEGuidance: Map<string, unknown>;
  readonly _crossTurnDedup: CrossTurnDedup | null;
  readonly _readBudget: ReadPathBudget | null;
  readonly conversation: ConversationState;
  readonly bash: BashTool;
  readonly modelId: string;
  readonly mode: AgentMode;
  fireHook(
    input: Parameters<typeof executeEventHooks>[0],
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof executeEventHooks>>>;
  hookFailed(event: string): (err: unknown) => void;
  getSessionSnapshot(): SessionSnapshot | null;
  getSessionId(): string | null;
  startNewSession(): SessionSnapshot | null;
}

export async function clearHistory(host: SessionResetHost): Promise<void> {
  // D-09: Extract messages accumulated since last clear BEFORE reset
  try {
    emitTranscriptToDisk(host.conversation.view(), host.getSessionId(), "cli-clear", host.bash.getCwd());
  } catch {
    /* fail-open */
  }
  // D-05: redundant safety — extractSession already swallows; a failure here is logged, never thrown.
  await extractSession(host.conversation.view(), host.bash.getCwd(), "cli-clear", host.getSessionId()).catch(
    (err: unknown) => {
      logger.debug("orchestrator", "clearHistory: transcript extract failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    },
  );
  host.startNewSession();
}

export function startNewSession(host: SessionResetHost): SessionSnapshot | null {
  if (host.sessionStartHookFired) {
    const endInput: SessionEndHookInput = {
      hook_event_name: "SessionEnd",
      session_id: host.session?.id,
      cwd: host.bash.getCwd(),
    };
    host.fireHook(endInput).catch(host.hookFailed("SessionEnd"));
    host.sessionStartHookFired = false;
  }

  // Reset token counters, cost, and compaction state for the new session
  statusBarStore.setState({
    in_tokens: 0,
    out_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    session_usd: 0,
    spend_unknown: undefined,
    ctx_tokens: 0,
    compaction_summary: undefined,
  });
  // The new session has no prior or detached spend: its total is the run.
  if (host.ownsSessionCost) resetSessionCost();

  host.compaction.resetForNewSession();
  host._pinnedSeqs.clear();
  // Reactive-escalation counter (see `shouldReactivelyEscalate` /
  // "Reactive escalation to sub-session" above) is scoped to ONE session's
  // prior turn, not the process. Without this reset, session
  // 697419024ec8 — a BRAND NEW session with no turn of its own yet —
  // logged `prevTurnToolChars: 621952`, the exact value left over from a
  // PRIOR session (1e9db4d68da0) that ran in the same long-lived Agent
  // instance, and reactively spawned a sub-session it never needed.
  host._lastTurnToolChars = 0;
  // Same leak shape, sibling field: the cold-first-turn ordinal (see its
  // field doc above) gates `coldFirstTurn: self._turnLoadOrdinal === 1` at
  // the top-level-tool-load report site — the code's own evidence for "is
  // this the session's first turn". Left unreset, a process serving several
  // sessions undercounts cold-first-turns for every session after the
  // first (ordinal keeps climbing from the PRIOR session instead of
  // restarting at 0).
  host._turnLoadOrdinal = 0;
  // Same shape again: both are explicitly SESSION-scoped accumulators (see
  // their field docs — "surfaced earlier in THIS session" / per-session EE
  // guidance) injected into every turn's prompt
  // ("[EE Session Guidance — avoid these patterns...]" in
  // message-processor.ts). Left unreset, a brand-new session's first turn
  // would see stale warning ids / guidance carried over from an unrelated
  // prior session in the same long-lived Agent instance.
  host._priorWarningIdsInSession.clear();
  host._sessionEEGuidance.clear();
  // Same shape again: CrossTurnDedup's own module doc says "One CrossTurnDedup
  // instance lives on the Orchestrator for the lifetime of the session", but
  // nothing enforced that — the cache, hit/stub counters, and turn ordinal all
  // survived a session boundary on this long-lived Agent instance. Left
  // unreset, a brand-new session's dedup stats (logged tagged with the NEW
  // session id in message-processor.ts) would carry hits/content from an
  // unrelated prior session, corrupting the per-session cost-leak attribution
  // the class exists to make falsifiable. ReadPathBudget documents the same
  // "per session" / "session-lifetime budget object" contract for the same
  // reason (re-read cap keyed by path) and had the identical gap.
  host._crossTurnDedup?.clear();
  host._readBudget?.clear();
  // An approved plan belongs to the session that approved it. carryOverPlanContext keeps the
  // held plan on a bare "continue", so without this reset a /clear'd session inherited the
  // previous session's plan in its system prompt (plan-context-clear.test.ts).
  host.planContext = null;

  if (!host.sessionStore) {
    host.conversation.clear();
    return null;
  }

  host.sessionStore = new SessionStore(host.bash.getCwd());
  host.workspace = host.sessionStore.getWorkspace();
  // Collapse double startNewSession() calls into a single row. The current
  // session is REUSED (not orphaned with a fresh createSession) when it is
  // brand-new and empty — no persisted messages in memory AND no title.
  // Root cause of ~60% orphaned session rows (1187/1966): the /clear slash
  // path calls clearHistory() — which already starts a new session — and then
  // resetToNewSession(), which started ANOTHER. The first session never
  // received any work and was left title-less and empty. The first call here
  // still sees the prior conversation in `host.conversation` (non-empty → new
  // row, correct); the immediate second call sees the just-cleared empty
  // session and reuses it instead of creating a twin.
  const cur = host.session;
  if (cur && host.conversation.length === 0 && !cur.title) {
    host.conversation.clear();
    return host.getSessionSnapshot();
  }
  host.session = host.sessionStore.createSession(host.modelId, host.mode, host.bash.getCwd());
  host.conversation.clear();
  return host.getSessionSnapshot();
}
