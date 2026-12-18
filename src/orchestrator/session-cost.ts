/**
 * src/orchestrator/session-cost.ts
 *
 * The status bar's session total (`session_total_usd`): what the whole session
 * chain has cost, not only this process run (`session_usd`, which restarts at 0).
 *
 *   total = prior usage_events of the chain (before this process opened it)
 *         + detached-job spend attributed to the chain (cost log)
 *         + this run (session_usd, then every increment via addRunSpend)
 *
 * Both reads come from `collectSessionSpend` — the collectors `usage forensics`
 * uses — loaded lazily so the forensics module stays off the startup path.
 * A generation counter drops a result that resolves after the session changed.
 *
 * The store is process-global, so only ONE agent owns the total: the primary
 * TUI/headless agent (AgentOptions.ownsSessionCost). Other in-process agents
 * (Telegram) still add to the run counter but never seed, reset or grow the total.
 */

import { statusBarStore } from "../state/status-bar-store.js";
import { getSessionChain } from "../storage/transcript.js";
import { unpricedModelsInChain } from "../storage/usage.js";
import { logger } from "../utils/logger.js";

let generation = 0;
let ownerSessionId: (() => string | null | undefined) | null = null;

/**
 * Register the primary agent's live session id (it follows rotations and
 * sub-session forks). Returns an unregister function.
 */
export function registerSessionCostOwner(currentSessionId: () => string | null | undefined): () => void {
  ownerSessionId = currentSessionId;
  return () => {
    if (ownerSessionId === currentSessionId) ownerSessionId = null;
  };
}

/** Whether spend billed to `sessionId` belongs to the session the primary agent is on. */
export function ownsSessionCostFor(sessionId: string | null | undefined): boolean {
  return !!sessionId && ownerSessionId !== null && ownerSessionId() === sessionId;
}

/** A brand-new (or switched-to empty) session: the total equals the run, detached jobs are none. */
export function resetSessionCost(): void {
  generation += 1;
  statusBarStore.setState({
    session_total_usd: statusBarStore.getState().session_usd,
    detached_usd: 0,
    session_spend_unknown: undefined,
  });
}

/**
 * Seed the session total for a resumed session. `openedAt` is when this process
 * opened it: usage_events from then on are already in the run counter. On
 * failure the total stays undefined (the UI shows the run only) and is logged.
 */
export async function seedSessionCost(sessionId: string, openedAt: string): Promise<void> {
  generation += 1;
  const mine = generation;
  statusBarStore.setState({ session_total_usd: undefined, detached_usd: undefined, session_spend_unknown: undefined });
  try {
    const { collectSessionSpend } = await import("../cli/cost-forensics.js");
    const spend = collectSessionSpend(sessionId, { usageBefore: openedAt });
    // Earlier custom-provider calls sum to $0 in cost_micros: the total is then a lower bound.
    const unpriced = unpricedModelsInChain(getSessionChain(sessionId), openedAt);
    if (mine !== generation) return;
    statusBarStore.setState({
      session_spend_unknown: unpriced.length > 0 ? true : undefined,
      session_total_usd: spend.usageUsd + spend.worker.usd + statusBarStore.getState().session_usd,
      detached_usd: spend.worker.usd,
    });
  } catch (err) {
    logger.warn("orchestrator", "session cost seed failed; status bar shows the run only", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Re-read the chain's detached-job spend after a completion notice was consumed
 * and move the total by the difference. A full recompute (not a delta from the
 * notice) so repeated or overlapping refreshes never count a job twice.
 */
export async function refreshDetachedSpend(sessionId: string): Promise<void> {
  const mine = generation;
  try {
    const { collectSessionSpend } = await import("../cli/cost-forensics.js");
    const workerUsd = collectSessionSpend(sessionId).worker.usd;
    if (mine !== generation) return;
    const prev = statusBarStore.getState();
    statusBarStore.setState({
      detached_usd: workerUsd,
      session_total_usd:
        prev.session_total_usd === undefined
          ? undefined
          : prev.session_total_usd + workerUsd - (prev.detached_usd ?? 0),
    });
  } catch (err) {
    logger.warn("orchestrator", "detached spend refresh failed; session total unchanged", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Run `task` after the current turn of the event loop, so it never delays startup or a prompt. */
export function deferSessionCost(task: () => Promise<void>): void {
  const timer = setTimeout(() => {
    void task();
  }, 0);
  timer.unref?.();
}
