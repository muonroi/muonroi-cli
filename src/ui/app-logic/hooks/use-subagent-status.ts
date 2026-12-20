/**
 * hooks/use-subagent-status.ts — one job: follow the main agent's active sub-agent status (ignoring other
 * agents' turns) and drop the Telegram remnant's sub-agent listeners on unmount.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ActiveTurnState } from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { SubagentStatus } from "../../../types/index.js";

export interface SubagentStatusParams {
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  setActiveSubagent: Dispatch<SetStateAction<SubagentStatus | null>>;
  telegramSubagentUnsubsRef: RefObject<Map<number, () => void>>;
}

export function useSubagentStatus(params: SubagentStatusParams) {
  const { activeTurnRef, agent, setActiveSubagent, telegramSubagentUnsubsRef } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(
    () =>
      agent.onSubagentStatus((status) => {
        if (activeTurnRef.current?.agent !== agent) return;
        setActiveSubagent(status);
      }),
    [agent],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: telegramSubagentUnsubsRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  useEffect(
    () => () => {
      for (const unsubscribe of telegramSubagentUnsubsRef.current.values()) {
        unsubscribe();
      }
      telegramSubagentUnsubsRef.current.clear();
    },
    [],
  );
}
