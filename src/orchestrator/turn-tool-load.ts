/**
 * One job: record a turn's tool-output load (the signal reactive escalation reads on the
 * next turn) and log the heavy-turn telemetry that measures the cold-first-turn hole.
 * Moved from orchestrator.ts (Agent split phase 3); the load and ordinal stay Agent
 * fields (agent.test.ts reads them), written through the host.
 */

import type { SessionStore } from "../storage/index.js";
import { logInteraction } from "../storage/index.js";
import type { SessionInfo } from "../types/index";
import { logger } from "../utils/logger.js";
import { getReactiveDelegationThresholdChars } from "./reactive-delegation.js";

/** The Agent state the report writes and reads (late-bound). */
export interface TurnToolLoadHost {
  _lastTurnToolChars: number;
  _turnLoadOrdinal: number;
  readonly session: SessionInfo | null;
  readonly sessionStore: SessionStore | null;
}

export function reportTurnToolLoad(host: TurnToolLoadHost, chars: number): void {
  host._lastTurnToolChars = Number.isFinite(chars) && chars > 0 ? chars : 0;
  host._turnLoadOrdinal += 1;
  // Cold-first-turn instrument: record every turn whose load crosses the
  // reactive threshold, tagged with its ordinal. A later query counts what
  // fraction of threshold-crossing turns are ordinal 1 (the un-isolatable
  // cold turn) — the evidence that gates building an in-turn checkpoint.
  try {
    if (host.session && host._lastTurnToolChars >= getReactiveDelegationThresholdChars()) {
      // isolated = the heavy turn ran in a forked child (router SPAWN,
      // reactive escalation, or rotation), so the parent never held it.
      // The cold-first-turn HOLE is specifically coldFirstTurn && !isolated
      // — a turn-1 blow-up that landed in the parent because neither the
      // router nor reactive escalation caught it. Recording `isolated`
      // stops the metric from over-counting router-isolated heavy turns.
      const kind = host.sessionStore?.getSessionKind(host.session.id) ?? "conversation";
      const isolated = kind !== "conversation";
      logInteraction(host.session.id, "turn_tool_load", {
        data: {
          chars: host._lastTurnToolChars,
          ordinal: host._turnLoadOrdinal,
          coldFirstTurn: host._turnLoadOrdinal === 1,
          isolated,
          kind,
          threshold: getReactiveDelegationThresholdChars(),
        },
      });
    }
  } catch (err) {
    logger.debug("orchestrator", "turn_tool_load telemetry failed (best-effort)", {
      error: (err as Error)?.message,
    });
  }
}
