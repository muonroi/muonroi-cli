// worker-setup-runtime.ts — one job: choose the worker's model and runtime (the child model id,
// the routed-model status, the resolved runtime and its capabilities with the computer-worker
// refusal, the step limit and the per-turn provider options). Moved from StreamRunner.setup;
// never imports stream-runner.ts.

import { normalizeModelId } from "../models/registry.js";
import { getProviderCapabilities } from "../providers/capabilities.js";
import type { ResolvedModelRuntime } from "../providers/runtime.js";
import { buildTurnProviderOptions, requireRuntimeProvider, resolveModelRuntime } from "../providers/runtime.js";
import { statusBarStore } from "../state/status-bar-store.js";
import type { TaskRequest } from "../types/index";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { COMPUTER_MODEL, VISION_MODEL } from "./prompts";
import type { SetupShortCircuit, StreamRunnerDeps } from "./stream-runner-types.js";
import type { WorkerAgentKind } from "./worker-setup-admission.js";

/** The child model: the request's, the vision/computer model, a custom agent's, or the role's. */
export function resolveWorkerModelId(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "resolveModelForTask">,
  agent: WorkerAgentKind,
): string {
  const { isVision, isComputer, custom, isExplore, isVerify, isVerifyDetect, isVerifyManifest } = agent;
  // Resolve child model early so we can pass modelId to createBuiltinTools
  // (needed for vision-proxy tools: analyze_image / ask_vision_proxy).
  return normalizeModelId(
    request.modelId
      ? request.modelId
      : isVision
        ? VISION_MODEL
        : isComputer
          ? COMPUTER_MODEL
          : custom
            ? custom.model
            : deps.resolveModelForTask(
                isExplore ? "explore" : isVerify || isVerifyDetect || isVerifyManifest ? "verify" : "general",
              ),
  );
}

/** The worker's resolved runtime and its provider capabilities. */
export interface WorkerRuntime {
  kind: "runtime";
  childRuntime: ResolvedModelRuntime;
  taskCaps: ReturnType<typeof getProviderCapabilities>;
}

/**
 * Show a routed child model in the status bar, resolve the child runtime through the factory,
 * and refuse a computer worker whose runtime cannot run client tools.
 */
export function resolveWorkerRuntime(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getModelId" | "getSessionId" | "getPromptCacheSessionId">,
  {
    agentKey,
    childModelId,
    isVision,
    isComputer,
  }: { agentKey: string; childModelId: string; isVision: boolean; isComputer: boolean },
): WorkerRuntime | SetupShortCircuit {
  const topModelId = deps.getModelId();
  if (childModelId !== topModelId) {
    statusBarStore.setState({ routed_from: topModelId, model: childModelId });
  }
  // Bước 2 / H1: sub-agents (vision included) resolve through the factory like
  // every other call. The old vision branch spread the resolved runtime then
  // REPLACED `model` with a freshly-built `factoryForModel(...)` handle — the
  // one path that bypassed the metered gate (an unwrapped, unmetered model).
  // `resolveModelRuntime` already derives the factory from the CHILD model's
  // own provider (the original cross-wire bug the override guarded against is
  // fixed there) AND picks responses-vs-chat via the provider strategy, so the
  // override is now pure bypass. Drop it; stamp the stage for attribution (H8).
  const childRuntime = resolveModelRuntime(childModelId, {
    stage: isVision ? "vision" : "subagent",
    sessionId: deps.getSessionId(),
    // Affinity headers hash the same id as childProviderOptions' promptCacheKey below.
    cacheSessionId: deps.getPromptCacheSessionId?.() ?? deps.getSessionId(),
    reasoningEffort: request.reasoningEffort,
  });
  const taskCaps = getProviderCapabilities(requireRuntimeProvider(childRuntime));
  if (isComputer && !taskCaps.supportsClientTools(childRuntime.modelInfo)) {
    return {
      kind: "short-circuit",
      result: {
        success: false,
        output:
          "Computer sub-agent requires a tool-capable model, but the selected runtime does not support client tools.",
        task: {
          agent: agentKey,
          description: request.description,
          summary: "Computer sub-agent could not start because the chosen model does not support tools.",
        },
      },
    };
  }
  return { kind: "runtime", childRuntime, taskCaps };
}

/** The step limit (none inside an /ideal run) and the per-turn provider options. */
export function workerStepsAndOptions(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getMaxToolRounds" | "getSessionId" | "getPromptCacheSessionId">,
  childRuntime: ResolvedModelRuntime,
): { maxSteps: number; childProviderOptions: Record<string, unknown> | undefined } {
  // The main agent manages its sub-agents, so don't apply an arbitrary hard limit.
  // Inside an `/ideal` run there is no step count at all (user decision: no
  // limits) — not even one a request asks for. That loop ends on the model's own
  // stop, the no-progress guard (see runStream), or the hang watchdogs.
  const unlimited = isIdealRunUnlimited();
  const maxSteps = unlimited ? Number.POSITIVE_INFINITY : (request.maxToolRounds ?? deps.getMaxToolRounds() * 2);

  // F1 parity — derive per-turn providerOptions so the sub-agent OpenAI calls
  // carry a stable session-derived promptCacheKey (every tool round routes to
  // the same cache node, keeping the unchanging prefix cached). The top-level
  // turn does this in message-processor.ts; the sub-agent path previously used
  // only resolve-time childRuntime.providerOptions (no cache key). Guard on a
  // resolvable provider so a runtime without catalog modelInfo (vision/computer
  // constants) falls back to the resolve-time options instead of throwing.
  const childProviderOptions = childRuntime.modelInfo?.provider
    ? (buildTurnProviderOptions(childRuntime, {
        sessionId: deps.getPromptCacheSessionId?.() ?? deps.getSessionId(),
      }) ?? (childRuntime.providerOptions as Record<string, unknown> | undefined))
    : (childRuntime.providerOptions as Record<string, unknown> | undefined);
  return { maxSteps, childProviderOptions };
}
