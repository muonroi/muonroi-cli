import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";
import { getSessionChain } from "./session-chain.js";

export { getSessionChain, getSessionChainInfos, type SessionChainNode } from "./session-chain.js";
export {
  getLastApprovedPlan,
  getLastTodoWriteArgs,
  persistApprovedPlan,
  sessionUsedFlowWorkflow,
} from "./session-plan-state.js";
export { buildChatEntries } from "./transcript-chat-entries.js";
export {
  appendCompaction,
  loadLatestCompaction,
  revertLatestCompaction,
  setLatestCompactionShrink,
} from "./transcript-compactions.js";
export {
  loadRawTranscript,
  loadSessionChainTranscriptState,
  loadTranscript,
  loadTranscriptState,
} from "./transcript-load.js";
export { appendMessages, appendSystemMessage, getNextMessageSequence } from "./transcript-messages.js";
export {
  markLatestPendingMessageErrored,
  markMessageCompleted,
  markMessageErrored,
  markToolCallErrored,
  persistMessageWriteAhead,
  persistToolCallWriteAhead,
  persistToolResultWriteAhead,
  sweepStalePendingRows,
} from "./transcript-write-ahead.js";

/** The `/ideal start` a session's orchestrator is coordinating (see orchestrator/ideal-coordination.ts). */
export interface PersistedIdealRun {
  goal: string;
  /** ISO timestamp; every delegation started at or after it belongs to the run. */
  startedAt: string;
  /** HEAD of the repository when the run started; the base of "commits since" (orchestrator/deliverable-gate.ts). */
  baseCommit?: string;
  /** Host autopilot state (orchestrator/ideal-autopilot.ts); absent on records written before it existed. */
  autopilot?: PersistedAutopilot;
}

/** Why the host stopped starting turns by itself; orchestrator/ideal-autopilot.ts describes each. */
export const AUTOPILOT_STOP_REASONS = [
  "complete",
  "budget_turns",
  "budget_cost",
  "budget_wall",
  "no_progress",
  "user_message",
  "user_interrupt",
  "user_abort",
  "needs_human",
  "autowake_off",
  "error",
] as const;
export type AutopilotStopReason = (typeof AUTOPILOT_STOP_REASONS)[number];

/** What the host last observed; progress is any difference between two of these. */
export interface AutopilotSignals {
  /** Fingerprint of the working tree (HEAD + every changed file's path/mtime/size). */
  workspace: string;
  /** Delegations of the run that were started / that reached a terminal status. */
  delegationsStarted: number;
  delegationsFinished: number;
  /** FLOW phase | plan verified | implementation verification. */
  flow: string;
}

export interface PersistedAutopilot {
  status: "running" | "stopped";
  /** ISO; start of the budget window. Reset by `/ideal start` and `/ideal resume`. */
  armedAt: string;
  /** Turns the host started itself in this budget window. */
  turns: number;
  /** Same, across every window of this run (resume keeps counting). */
  totalTurns: number;
  /** Consecutive turn ends with no host-observable progress. */
  noProgressStreak: number;
  /** Consecutive turns ended by a transient (watchdog) error; absent in records written before it existed = 0. */
  transientErrorStreak?: number;
  signals: AutopilotSignals;
  /** USD spent in this window as of the last evaluation; null when unmeasurable. */
  spentUsd: number | null;
  stop?: { reason: AutopilotStopReason; detail: string; at: string };
}

function parseAutopilot(value: unknown): PersistedAutopilot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const a = value as Partial<PersistedAutopilot>;
  const sig = a.signals as Partial<AutopilotSignals> | undefined;
  const stop = a.stop as Partial<NonNullable<PersistedAutopilot["stop"]>> | undefined;
  const validStop =
    stop === undefined ||
    (typeof stop.detail === "string" &&
      typeof stop.at === "string" &&
      (AUTOPILOT_STOP_REASONS as readonly string[]).includes(stop.reason as string));
  if (
    (a.status !== "running" && a.status !== "stopped") ||
    typeof a.armedAt !== "string" ||
    !Number.isSafeInteger(a.turns) ||
    !Number.isSafeInteger(a.totalTurns) ||
    !Number.isSafeInteger(a.noProgressStreak) ||
    !(a.transientErrorStreak === undefined || Number.isSafeInteger(a.transientErrorStreak)) ||
    !sig ||
    typeof sig.workspace !== "string" ||
    !Number.isSafeInteger(sig.delegationsStarted) ||
    !Number.isSafeInteger(sig.delegationsFinished) ||
    typeof sig.flow !== "string" ||
    !(a.spentUsd === null || typeof a.spentUsd === "number") ||
    !validStop
  )
    return undefined;
  return a as PersistedAutopilot;
}

const IDEAL_RUN_TOOL = "__ideal_run";

/**
 * Persist (or, with `null`, close) the session's `/ideal` run record, so
 * `/ideal status` and `/ideal abort` still find the run after a CLI restart or
 * `--session` resume. Keyed on the SESSION, never on the working directory:
 * `.planning/` state belongs to the cwd and would leak into sessions that never
 * started the run (project_cwd_owned_state_leaks_into_sessions).
 *
 * Stored as a synthetic tool_call row like `__approved_plan` above — no new
 * table or migration; the newest row wins, and a `closed` row ends the run.
 * Returns false (after logging) when the row could not be written.
 */
export function persistIdealRun(sessionId: string, run: PersistedIdealRun | null): boolean {
  if (!sessionId) return false;
  const now = new Date().toISOString();
  const toolCallId = `ideal-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    getDatabase()
      .prepare(`
      INSERT INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at, completed_at)
      VALUES (?, 0, ?, ?, ?, 'completed', ?, ?)
    `)
      .run(sessionId, toolCallId, IDEAL_RUN_TOOL, JSON.stringify(run ?? { closed: true }), now, now);
    return true;
  } catch (err) {
    logger.error("storage", "Failed to persist /ideal run record", {
      sessionId,
      closing: run === null,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** The session family's open `/ideal` run, or null when none was started or the last one was closed. */
export function getLastIdealRun(sessionId: string): PersistedIdealRun | null {
  const chain = getSessionChain(sessionId);
  if (chain.length === 0) return null;
  let argsJson: string | undefined;
  try {
    argsJson = (
      getDatabase()
        .prepare(`
      SELECT args_json FROM tool_calls
      WHERE tool_name = ? AND session_id IN (${chain.map(() => "?").join(",")})
      ORDER BY id DESC
      LIMIT 1
    `)
        .get(IDEAL_RUN_TOOL, ...chain) as { args_json: string } | undefined
    )?.args_json;
  } catch (err) {
    logger.error("storage", "Failed to read /ideal run record", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  if (!argsJson) return null;
  try {
    const parsed = JSON.parse(argsJson) as Partial<PersistedIdealRun> & { closed?: boolean };
    if (parsed.closed || typeof parsed.goal !== "string" || typeof parsed.startedAt !== "string") return null;
    const autopilot = parseAutopilot(parsed.autopilot);
    if (parsed.autopilot !== undefined && !autopilot)
      logger.warn("storage", "Unreadable /ideal autopilot state — treating the autopilot as not armed", { sessionId });
    return {
      goal: parsed.goal,
      startedAt: parsed.startedAt,
      ...(typeof parsed.baseCommit === "string" && parsed.baseCommit ? { baseCommit: parsed.baseCommit } : {}),
      ...(autopilot ? { autopilot } : {}),
    };
  } catch (err) {
    logger.error("storage", "Unparseable /ideal run record — treating the run as absent", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
