/**
 * hooks/use-exit.ts — one job: exit the app: best-effort EE session-end reconciliation, stop the
 * remnant bridge, then call onExit.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type RefObject } from "react";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface ExitParams {
  agent: Agent;
  bridgeRef: RefObject<any>;
  onExit: any;
}

export function useExit(params: ExitParams) {
  const { agent, bridgeRef, onExit } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: bridgeRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  const handleExit = useCallback(() => {
    // Best-effort EE session-end reconciliation (fire-and-forget)
    try {
      const { getDefaultEEClient: getEE, getLastSurfacedState: getSurfaced } = require("../../../ee/intercept.js");
      const { surfacedIds, timestamp } = getSurfaced();
      const ee = getEE();
      const cwd = agent.getCwd();

      // Prompt-stale: mark surfaced suggestions as stale on session end
      if (surfacedIds.length > 0) {
        ee.promptStale({
          state: { surfacedIds, timestamp },
          nextPromptMeta: { trigger: "session-end" as const, cwd, tenantId: "local" },
        }).catch(() => {});
      }
    } catch {
      // Swallow all errors — exit must never fail due to EE
    }

    void bridgeRef.current?.stop();
    bridgeRef.current = null;
    onExit?.();
  }, [onExit, agent]);
  return { handleExit };
}
