/**
 * A session's conversation tree: the root it descends from plus every rotation / sub-agent
 * descendant, in creation order, and the per-node metadata the rail's "Sessions" block shows.
 */
import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";

/**
 * One node of the session tree that a single resumed TUI hosts: the root
 * conversation plus every rotation / sub-agent descendant. Powers the rail's
 * "Sessions" block so the multi-session structure is visible after resume
 * (the message content is already merged by loadSessionChainTranscriptState;
 * this exposes WHICH sessions produced it).
 */
export interface SessionChainNode {
  id: string;
  kind: "conversation" | "rotation" | "subagent" | null;
  model: string | null;
  status: string | null;
  messageCount: number;
  parentId: string | null;
  /** Tree depth: 0 = root, 1 = direct child, … (for indented rendering). */
  depth: number;
  /** True for the node whose id was passed to resume (the "current" session). */
  isCurrent: boolean;
}

/**
 * Enumerate the full session chain (root + all descendants) with per-session
 * metadata, ordered root-first then by creation time. Read-only; safe to call
 * on every render. Returns a single-node array for a session with no children.
 */
export function getSessionChainInfos(sessionId: string): SessionChainNode[] {
  const chain = getSessionChain(sessionId);
  if (chain.length === 0) return [];
  const db = getDatabase();
  const placeholders = chain.map(() => "?").join(",");
  let rows: Array<{
    id: string;
    parent_session_id: string | null;
    kind: string | null;
    model: string | null;
    status: string | null;
    created_at: string;
    msgs: number;
  }> = [];
  try {
    rows = db
      .prepare(`
        SELECT s.id, s.parent_session_id, s.kind, s.model, s.status, s.created_at,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS msgs
        FROM sessions s
        WHERE s.id IN (${placeholders})
      `)
      .all(...chain) as typeof rows;
  } catch (err) {
    logger.error("storage", "getSessionChainInfos query failed", {
      sessionId,
      message: (err as Error)?.message,
    });
    return [];
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const depthOf = (id: string): number => {
    let depth = 0;
    let cur: string | undefined = id;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const parent: string | null = byId.get(cur)?.parent_session_id ?? null;
      // Only count parents that are inside this chain (the walk-up root has none).
      if (parent && byId.has(parent)) {
        depth++;
        cur = parent;
      } else {
        break;
      }
    }
    return depth;
  };

  const nodes: SessionChainNode[] = chain
    .map((id) => byId.get(id))
    .filter((r): r is NonNullable<typeof r> => r !== undefined)
    .map((r) => ({
      id: r.id,
      kind: (r.kind as SessionChainNode["kind"]) ?? null,
      model: r.model,
      status: r.status,
      messageCount: r.msgs,
      parentId: r.parent_session_id,
      depth: depthOf(r.id),
      isCurrent: r.id === sessionId,
    }));

  // Render order: shallowest first (root → children → grandchildren) so the rail
  // always shows the parent on top with descendants indented under it. Ties keep
  // getSessionChain's created_at order. A stable index-carrying sort — chain
  // created_at can tie at second granularity, so depth is the deterministic key.
  const chainIndex = new Map(nodes.map((n, i) => [n.id, i]));
  return nodes.sort((a, b) => a.depth - b.depth || chainIndex.get(a.id)! - chainIndex.get(b.id)!);
}

export function getSessionChain(sessionId: string): string[] {
  logger.debug("storage", "Resolving session chain", { sessionId });
  const db = getDatabase();

  // 1. Walk up to the root parent
  let rootId = sessionId;
  const visitedUp = new Set<string>();
  while (rootId && !visitedUp.has(rootId)) {
    visitedUp.add(rootId);
    try {
      const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(rootId) as
        | { parent_session_id: string | null }
        | undefined;
      if (row?.parent_session_id) {
        rootId = row.parent_session_id;
      } else {
        break;
      }
    } catch (err) {
      // The chain falls back to the subtree under the last resolved ancestor,
      // which undercounts the resumed session's cost total — make that visible.
      logger.warn("storage", "getSessionChain: parent lookup failed — chain truncated", {
        sessionId,
        at: rootId,
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }

  // 2. Find all descendants of the root session using a BFS queue to handle multiple child branches
  const allIds = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    try {
      const children = db.prepare("SELECT id FROM sessions WHERE parent_session_id = ?").all(currentId) as Array<{
        id: string;
      }>;
      for (const child of children) {
        if (!allIds.has(child.id)) {
          allIds.add(child.id);
          queue.push(child.id);
        }
      }
    } catch (err) {
      logger.error("storage", `Failed to query child sessions for ${currentId} during walk`, { error: err });
    }
  }

  // 3. Sort chronologically by querying the database for all matched sessions ordered by created_at.
  // created_at is a millisecond ISO string, so a parent and the child forked
  // from it in the same millisecond TIE — and SQLite then returns them in its
  // scan order (the random-hex primary key), putting the child FIRST about half
  // the time. Every consumer treats chain[0] as the root (buildChatEntries skips
  // index 0 when reconciling absorbed answers / helper receipts; the resume
  // transcript concatenates in chain order), so the tie must break by insertion
  // order: rowid is monotonic on this rowid table, and a child row is always
  // INSERTed after its parent already exists (createSession, then linkChild).
  let chain: string[] = [];
  try {
    const placeholders = Array.from(allIds)
      .map(() => "?")
      .join(",");
    const sortedRows = db
      .prepare(`
      SELECT id FROM sessions
      WHERE id IN (${placeholders})
      ORDER BY created_at ASC, rowid ASC
    `)
      .all(...Array.from(allIds)) as Array<{ id: string }>;
    chain = sortedRows.map((r) => r.id);
  } catch (err) {
    logger.error("storage", `Failed to sort session chain for root ${rootId}`, { error: err });
    // Fallback to unsorted array if query fails
    chain = Array.from(allIds);
  }
  logger.debug("storage", "Resolved session chain successfully", { sessionId, chainLength: chain.length, chain });
  return chain;
}
