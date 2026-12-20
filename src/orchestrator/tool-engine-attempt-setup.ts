// Compaction before one stream attempt (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md): resolve the window the
// attempt compacts against (a sub-session is clamped), run the summarizing compaction
// (relaxed after an overflow), and surface its stall notice or the no-window notice as a
// toast. Returns that window. Moved verbatim from runStreamAttempt (inside its try, so a
// throw still reaches handleAttemptError). Must not import tool-engine.ts or message-processor.ts.
import { takeNoAutoCompactionNotice } from "../providers/custom/context-notice.js";
import type { StreamChunk } from "../types/index";
import { effectiveCompactionWindowTokens } from "../utils/settings";
import { relaxCompactionSettings } from "./compaction";
import { takeProposerStallNotice } from "./compaction-stall-notice.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { TurnState } from "./tool-engine-state.js";

/** Compacts the session for this attempt; returns the compaction window in tokens. */
export async function* compactBeforeAttempt(
  turn: TurnState,
  cx: {
    deps: MessageProcessorDeps;
    provider: ToolEngineArgs["provider"];
    system: ToolEngineArgs["system"];
    signal: ToolEngineArgs["signal"];
  },
): AsyncGenerator<StreamChunk, number, unknown> {
  const { deps, provider, system, signal } = cx;
  const { getDatabase } = await import("../storage/db.js");
  const db = getDatabase();
  // Session-less turns throw here, as before deps were typed (known; stability backlog).
  const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(deps.session!.id) as
    | { parent_session_id: string | null }
    | undefined;
  const isSubSession = !!row?.parent_session_id;

  // A sub-session compacts against a 45K-token window regardless of the real
  // one — a budget, not a window guard. Inside `/ideal` the real window is
  // used (see effectiveCompactionWindowTokens); normal chat is unchanged.
  const contextWindow = effectiveCompactionWindowTokens(turn.modelInfo?.contextWindow || 0, isSubSession);

  const settings = turn.attemptedOverflowRecovery
    ? relaxCompactionSettings(deps.getCompactionSettings(contextWindow))
    : deps.getCompactionSettings(contextWindow);
  if (contextWindow) {
    await deps.compactForContext(provider, system, contextWindow, signal, settings, turn.attemptedOverflowRecovery);
    // Round 4 (G8 HIGH): `compactForContext`'s proposer call is bounded
    // and pings the turn watchdog now (compaction.ts), but a genuine
    // stall/timeout still falls back "gracefully" (no compaction this
    // turn) with no user-visible signal on its own — it's a plain
    // `async function`, not a generator, so it cannot yield a toast
    // itself. Surface it here instead of leaving the user to wonder
    // why the turn paused for a while with nothing on screen.
    const stallNotice = takeProposerStallNotice();
    if (stallNotice) {
      yield { type: "toast", toastLevel: "warn", content: stallNotice };
    }
  } else {
    // A custom model without a declared window is never compacted: say so once, or a long
    // session ends in the endpoint's context-overflow error with no hint why.
    const noWindowNotice = takeNoAutoCompactionNotice(turn.modelInfo);
    if (noWindowNotice) yield { type: "toast", toastLevel: "warn", content: noWindowNotice };
  }
  return contextWindow;
}
