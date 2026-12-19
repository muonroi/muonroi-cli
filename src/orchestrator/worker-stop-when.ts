// worker-stop-when.ts — one job: decide when a worker's tool loop stops (the step cap, the
// scope-ceiling step counter it ticks, and the no-progress guard for uncapped /ideal runs).

import type { streamText } from "ai";
import { createNoProgressStopWhen } from "./no-progress-guard.js";
import { incSessionStep, resolveCeiling } from "./scope-ceiling.js";
import type { WorkerCallEnv } from "./worker-call-state.js";

export interface WorkerStopWhen {
  /** Scope ceiling the per-step reminder and soft warn measure against. */
  _subCeiling: number;
  /** Step counter key of this worker call (`subagent:<callId>`). */
  _subCounterKey: string;
  _subStopWhen: Parameters<typeof streamText>[0]["stopWhen"];
}

export function createWorkerStopWhen(env: WorkerCallEnv): WorkerStopWhen {
  const { isExplore, subCallId, maxSteps, childRuntime } = env;
  // Phase 4 Plan 04 (4B) — mirror top-level scope-ceiling integration.
  // Sub-agent ceiling resolves against ("general", "medium") because the
  // sub-agent has no PIL ctx of its own; the caller already bounded the
  // work via maxSteps. We compose alongside that hard step cap so a
  // wandering sub-agent loop trips whichever fires first (logical OR).
  // Explore sub-agents are READ-ONLY research — a codebase investigation
  // legitimately needs more grep/read steps than the tight general/medium=10
  // cell allows. Cutting it early (esp. for reasoning models that front-load
  // Sub-agent ceiling is no longer a hard halt. Per user request:
  // "cũng áp dụng với sub agent nhé không nên hardcode maxtool mà nếu có
  // vấn đề gì sẽ có main agent (khi spawn) kiểm soát đừng hard"
  const _subCeiling = isExplore ? resolveCeiling("analyze", "large") : resolveCeiling("general", "medium");
  const _subCounterKey = `subagent:${subCallId}`;
  // `maxSteps` is Infinity only inside an `/ideal` run (see setup). A loop with no
  // step count must still end when it is going nowhere: stop after consecutive
  // steps that only repeat calls it already made with the same result.
  const _subNoProgress = Number.isFinite(maxSteps) ? null : createNoProgressStopWhen();
  const _subStopWhen = (async (state: { steps: ReadonlyArray<unknown> }) => {
    incSessionStep(_subCounterKey); // Keep telemetry counter ticking
    if (state.steps.length >= maxSteps) return true;
    if (_subNoProgress?.(state)) {
      console.error(
        `[stream-runner] sub-agent stopped: consecutive steps only repeated earlier calls with identical results ` +
          `(no progress) after ${state.steps.length} steps model=${childRuntime.modelId}`,
      );
      return true;
    }
    return false;
  }) as unknown as Parameters<typeof streamText>[0]["stopWhen"];
  return { _subCeiling, _subCounterKey, _subStopWhen };
}
