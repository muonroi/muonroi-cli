/**
 * hooks/use-scaffold-attempt.ts — one job: run one /init scaffold attempt (checkpointed, retryable) for both
 * submit branches of the init-new form.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type RefObject } from "react";
import type { InitNewFormState } from "../../components/init-new-form-card.js";
import { runScaffoldAttemptFlow, type ScaffoldCtx } from "../flows/scaffold.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { LiveUpdate } from "../../live-state.js";

export interface ScaffoldAttemptParams {
  agent: Agent;
  originalIdealPromptRef: RefObject<string | null>;
  processMessageRef: RefObject<
    (
      text: string,
      displayText?: string | undefined,
      internalActivity?: boolean | "autopilot" | undefined,
    ) => void | Promise<void>
  >;
  setInitNewForm: (update: LiveUpdate<InitNewFormState | null>) => void;
}

export function useScaffoldAttempt(params: ScaffoldAttemptParams) {
  const { agent, originalIdealPromptRef, processMessageRef, setInitNewForm } = params;
  // Scaffold-checkpoint integration — wraps initNewProject() so a single helper
  // serves both submit branches (design-preview + bb-template) and the R-key
  // retry on the error step. Persists a checkpoint at submitted/done/error to
  // .muonroi-flow/runs/<runId>/scaffold-checkpoint.json so future restarts can
  // (eventually) auto-resume. The error catch stamps the form with
  // errorRetryable=true + replayInputs so R-retry can re-run with no debate.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const runScaffoldAttempt = useCallback(
    async (replayInputs: NonNullable<InitNewFormState["replayInputs"]>) => {
      // Built inside the memoized callback: the bindings this render captured (deps below decide staleness).
      const ctx: ScaffoldCtx = {
        agent,
        originalIdealPromptRef,
        processMessageRef,
        setInitNewForm,
      };
      await runScaffoldAttemptFlow(replayInputs, ctx);
    },
    [agent, setInitNewForm],
  );
  return { runScaffoldAttempt };
}
