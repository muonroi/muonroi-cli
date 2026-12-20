/**
 * hooks/use-mode-actions.ts — one job: switch the agent mode (handing an accepted plan to the agent when
 * leaving plan mode) and cycle through the modes.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type SetStateAction } from "react";
import { MODES, type AgentMode, type Plan } from "../../../types/index";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface ModeActionsParams {
  activePlan: Plan | null;
  agent: Agent;
  mode: AgentMode;
  setModel: Dispatch<SetStateAction<string>>;
  setModeState: Dispatch<SetStateAction<AgentMode>>;
}

export function useModeActions(params: ModeActionsParams) {
  const { activePlan, agent, mode, setModel, setModeState } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const setMode = useCallback(
    (m: AgentMode) => {
      if (m === "agent" && mode === "plan" && activePlan) {
        const planText = [
          `# ${activePlan.title}`,
          activePlan.summary,
          "",
          ...activePlan.steps.map(
            (s, i) =>
              `${i + 1}. ${s.title}: ${s.description}${s.filePaths?.length ? ` (${s.filePaths.join(", ")})` : ""}`,
          ),
        ].join("\n");
        agent.setPlanContext(planText);
      }
      agent.setMode(m);
      setModeState(m);
      setModel(agent.getModel());
    },
    [agent, mode, activePlan, setModel],
  );
  const cycleMode = useCallback(() => {
    const idx = MODES.findIndex((m) => m.id === mode);
    setMode(MODES[(idx + 1) % MODES.length].id);
  }, [mode, setMode]);
  return { cycleMode };
}
