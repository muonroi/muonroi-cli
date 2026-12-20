import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";
import { getSessionChain } from "./session-chain.js";

export { getSessionChain, getSessionChainInfos, type SessionChainNode } from "./session-chain.js";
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

/**
 * Did THIS session (or any session in its chain) actually drive a FLOW workflow?
 *
 * The FLOW task list is derived from `.planning/PLAN.md`, which belongs to the
 * WORKING DIRECTORY, not to a session — every session opened in a repo that
 * once had a plan would otherwise inherit it. That is exactly how resuming a
 * chat that never wrote a todo came back with a pinned checklist of someone
 * else's finished plan. Restoring it is only correct when this conversation is
 * the one running that workflow.
 */
export function sessionUsedFlowWorkflow(sessionId: string): boolean {
  const chain = getSessionChain(sessionId);
  const db = getDatabase();
  for (const id of chain) {
    try {
      const row = db
        .prepare(`
          SELECT 1 AS hit
          FROM tool_calls
          WHERE session_id = ? AND (tool_name LIKE 'flow\\_%' ESCAPE '\\' OR tool_name LIKE 'gsd\\_%' ESCAPE '\\')
          LIMIT 1
        `)
        .get(id) as { hit: number } | undefined;
      if (row) return true;
    } catch (err) {
      logger.error("storage", "[transcript] sessionUsedFlowWorkflow query failed", {
        sessionId: id,
        message: (err as Error)?.message,
      });
    }
  }
  return false;
}

export function getLastTodoWriteArgs(sessionId: string): string | null {
  const chain = getSessionChain(sessionId);
  const db = getDatabase();
  for (let i = chain.length - 1; i >= 0; i--) {
    try {
      const row = db
        .prepare(`
          SELECT args_json
          FROM tool_calls
          WHERE session_id = ? AND tool_name = 'todo_write'
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(chain[i]) as { args_json: string } | undefined;
      if (row?.args_json) {
        return row.args_json;
      }
    } catch {
      // ignore and check parent
    }
  }
  return null;
}

/**
 * Persist the approved plan text for a session so that "tiếp tục"/"continue"
 * turns (which are classified as chitchat/general by PIL Pass 0) can re-inject
 * the APPROVED PLAN section into the system prompt instead of forgetting context.
 *
 * Stored as a synthetic tool_call row (tool_name='__approved_plan') so we reuse
 * the existing schema and getLast* query pattern without a new table/migration.
 * The planText is stored verbatim in args_json.
 */
export function persistApprovedPlan(sessionId: string, planText: string): void {
  if (!sessionId || !planText) return;
  const db = getDatabase();
  const toolCallId = `approved-plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  try {
    db.prepare(`
      INSERT OR REPLACE INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at, completed_at)
      VALUES (?, 0, ?, '__approved_plan', ?, 'completed', ?, ?)
    `).run(sessionId, toolCallId, planText, now, now);
  } catch {
    /* best-effort persistence; never block the turn */
  }
}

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

/** Load the most recent persisted approved plan for this session (or parent chain). */
export function getLastApprovedPlan(sessionId: string): string | null {
  const chain = getSessionChain(sessionId);
  const db = getDatabase();
  for (let i = chain.length - 1; i >= 0; i--) {
    try {
      // 1) Prefer our synthetic persisted row (written by setPlanContext + persistApprovedPlan).
      const synthetic = db
        .prepare(`
          SELECT args_json
          FROM tool_calls
          WHERE session_id = ? AND tool_name = '__approved_plan'
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(chain[i]) as { args_json: string } | undefined;
      if (synthetic?.args_json) {
        return synthetic.args_json;
      }

      // 2) Fallback: scan real plan tool_calls (respond_plan / generate_plan) written by
      //    council, PIL response-tools, or generate_plan UI. Extract a human-readable slice.
      const planRow = db
        .prepare(`
          SELECT args_json, tool_name
          FROM tool_calls
          WHERE session_id = ? AND tool_name IN ('respond_plan', 'generate_plan')
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(chain[i]) as { args_json: string; tool_name: string } | undefined;
      if (planRow?.args_json) {
        try {
          const parsed = JSON.parse(planRow.args_json);
          // respond_plan shape typically has { steps, assumptions?, risks? } or { plan: {...} }
          const candidate = parsed?.plan ?? parsed;
          if (candidate && (Array.isArray(candidate.steps) || typeof candidate === "object")) {
            return JSON.stringify(candidate, null, 2);
          }
          // generate_plan may carry raw text or { content, steps }
          if (typeof parsed === "string") return parsed;
          if (parsed && typeof parsed === "object") return JSON.stringify(parsed, null, 2);
        } catch {
          // not JSON — return as-is (may be a raw string payload)
          if (typeof planRow.args_json === "string" && planRow.args_json.trim().length > 0) {
            return planRow.args_json;
          }
        }
      }
    } catch {
      // ignore and check parent
    }
  }
  return null;
}
