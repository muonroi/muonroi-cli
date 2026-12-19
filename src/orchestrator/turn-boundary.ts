// One job: open and close a user turn's per-turn state — reset the step
// counter, dedup turn, compaction focus and mistake batch at the boundary;
// strip the `--budget-rounds` flag and cache the turn's intent fields; report
// the dedup re-serve cost when the turn ends. Moved from MessageProcessor.run
// (message-processor.ts) unchanged.

import { getMistakeDetector } from "../ee/mistake-detector.js";
import { fireTrajectoryEvent } from "../ee/session-trajectory.js";
import { logInteraction } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import { beginCompactionTurn } from "./compact-request.js";
import { parseBudgetOverride, resetSessionStep } from "./scope-ceiling.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";

/** Reset the per-turn counters at a user-turn boundary (the raw message is the trajectory excerpt). */
export function beginTurnBoundary(deps: MessageProcessorDeps, userMessage: string): void {
  deps.emitSubagentStatus(null);

  // Phase 5 Fix 1 — reset the per-session step counter at every user-turn
  // boundary. The original Phase 4 design kept the counter per-SESSION so a
  // wandering agent bursting 50 tools across pseudo-turns would still trip
  // the ceiling. In practice that punishes legitimate multi-turn work: turn
  // 1 fills the counter, turn 2 (even a deliberate continuation) is halted
  // almost immediately because the ceiling row may resolve smaller for the
  // continuation's classified task. A new user message is an explicit
  // human-in-the-loop signal — the user has seen results and chose to
  // continue. Reset the counter so each user turn gets the full budget the
  // matrix specifies for its own (taskType, size). Within-turn wandering
  // is still capped by the per-turn ceiling, which is the real concern.
  if (deps.session?.id) {
    resetSessionStep(deps.session.id);
  }

  // Phase C3: advance the cross-turn dedup turn counter so stubs can point
  // back to the correct prior turn.
  deps.crossTurnDedup?.beginTurn();

  // Compaction-consult turn boundary: the preservation focus the agent stated
  // via the `compact` tool is scoped to ONE user turn. Without this a focus
  // from an early turn would keep steering compactions many turns later.
  try {
    beginCompactionTurn();
  } catch (err) {
    logger.warn("orchestrator", "[message-processor] beginCompactionTurn failed", {
      error: (err as Error)?.message,
    });
  }

  // P0 native observation: turn boundary. Capture the prior batch via
  // resetBatch — file-revert detection (in the hook layer) reads it on
  // the first edit of the new turn. No language-based veto matching.
  try {
    getMistakeDetector().resetBatch();
    if (deps.session?.id) {
      fireTrajectoryEvent({
        ts: new Date().toISOString(),
        sessionId: deps.session.id,
        kind: "user_turn",
        excerpt: userMessage.slice(0, 200),
        vetoDetected: false,
      });
    }
  } catch {
    /* fail-open: detector state must never block the turn */
  }
}

/** Strip `--budget-rounds N` from the message, then cache the turn's intent fields from the cleaned text. */
export function applyTurnIntent(
  deps: MessageProcessorDeps,
  userMessage: string,
): { userMessage: string; _budgetOverride: ReturnType<typeof parseBudgetOverride> } {
  // Phase 4 Plan 04 (4B) — parse `--budget-rounds N` flag BEFORE PIL so the
  // flag never reaches the model and never biases intent classification.
  // The stashed override is consumed after PIL produces taskType + size.
  const _budgetOverride = parseBudgetOverride(userMessage);
  if (_budgetOverride.override !== undefined) {
    userMessage = _budgetOverride.cleanedPrompt;
  }

  // P0 native observation: cache turn-level intent fields for PreToolUse.
  deps.setTurnUserGoalExcerpt(userMessage.slice(0, 200));
  deps.setTurnAssistantReasoning("");
  return { userMessage, _budgetOverride };
}

/** Log the session's cumulative same-turn dedup re-serve cost, when there is any. */
export function reportDedupReserves(deps: MessageProcessorDeps): void {
  // Meter the C3 same-turn re-serve cost — the dedup deliberately re-bills
  // full content on same-turn re-reads (avoiding a worse single-read
  // fallback), and that cost was invisible. Emit cumulative per session so
  // cost-leak analysis can attribute it and a future policy fix is
  // falsifiable. Only when there is something to report.
  const dstats = deps.crossTurnDedup?.getStats();
  if (deps.session?.id && dstats && (dstats.sameTurnReservedChars > 0 || dstats.staleReserves > 0)) {
    logInteraction(deps.session.id, "dedup", {
      data: {
        hits: dstats.hits,
        sameTurnReserves: dstats.sameTurnReserves,
        sameTurnReservedChars: dstats.sameTurnReservedChars,
        approxTokens: Math.round(dstats.sameTurnReservedChars / 4),
        // Pointer-reachability repairs. Each staleReserve is a re-serve that
        // replaced a pointer at a payload compaction had already removed —
        // i.e. a nine-call dead-pointer loop that did not happen. Logged so
        // the dedup↔compaction fix stays falsifiable from the DB alone.
        staleReserves: dstats.staleReserves,
        staleReservedChars: dstats.staleReservedChars,
        invalidated: dstats.invalidated,
      },
    });
  }
}
