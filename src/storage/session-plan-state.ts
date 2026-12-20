/**
 * Read back the planning state a resumed session family restores from its tool_calls rows: whether
 * it drove a FLOW workflow, its last todo_write, and its approved plan (persisted as a synthetic
 * `__approved_plan` row).
 */
import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";
import { getSessionChain } from "./session-chain.js";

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
