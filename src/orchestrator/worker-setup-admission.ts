// worker-setup-admission.ts — one job: decide whether a worker request may start and what kind
// of worker it is (grant / command-capability / unknown-agent refusals, the agent kind, the
// child mode, the first activity text). Moved from StreamRunner.setup; never imports
// stream-runner.ts.

import { resolve } from "node:path";
import { resolveGateCatalog } from "../tools/run-gate.js";
import type { AgentMode, TaskRequest } from "../types/index";
import { type CustomSubagentConfig, loadValidSubAgents } from "../utils/settings";
import { workerMcpGrantError } from "./orchestration-policy.js";
import { findCustomSubagent } from "./prompts";
import type { SetupShortCircuit, StreamRunnerDeps } from "./stream-runner-types.js";
import { ASK_MODE_WORKER_AGENTS, workerCommandCapabilityError } from "./worker-dispatch-guard.js";

/** The worker's agent kind, resolved once per setup. */
export interface WorkerAgentKind {
  kind: "agent";
  agentKey: string;
  isExplore: boolean;
  isGeneral: boolean;
  isVision: boolean;
  isVerify: boolean;
  isVerifyDetect: boolean;
  isVerifyManifest: boolean;
  isComputer: boolean;
  subagents: CustomSubagentConfig[];
  custom: CustomSubagentConfig | undefined;
}

/** The grant and command-capability refusals, checked before anything else is prepared. */
export function refuseWorkerRequest(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getBash">,
): SetupShortCircuit | undefined {
  const grantError = workerMcpGrantError(request);
  if (grantError) return { kind: "short-circuit", result: { success: false, output: grantError } };
  // Durable jobs (artifactJobPath) were already checked at dispatch by DelegationManager.
  const capabilityError = request.artifactJobPath
    ? undefined
    : workerCommandCapabilityError(request, () =>
        resolveGateCatalog(request.cwd ? resolve(deps.getBash().getCwd(), request.cwd) : deps.getBash().getCwd()),
      );
  if (capabilityError) return { kind: "short-circuit", result: { success: false, output: capabilityError } };
  return undefined;
}

/** The agent kind (built-in or configured custom sub-agent); an unknown agent short-circuits. */
export function resolveWorkerAgent(request: TaskRequest): WorkerAgentKind | SetupShortCircuit {
  const agentKey = String(request.agent);
  const isExplore = agentKey === "explore";
  const isGeneral = agentKey === "general";
  const isVision = agentKey === "vision";
  const isVerify = agentKey === "verify";
  const isVerifyDetect = agentKey === "verify-detect";
  const isVerifyManifest = agentKey === "verify-manifest";
  const isComputer = agentKey === "computer";
  const subagents = loadValidSubAgents();
  const custom =
    !isExplore && !isGeneral && !isVision && !isVerify && !isVerifyDetect && !isVerifyManifest && !isComputer
      ? findCustomSubagent(agentKey, subagents)
      : undefined;

  if (
    !isExplore &&
    !isGeneral &&
    !isVision &&
    !isVerify &&
    !isVerifyDetect &&
    !isVerifyManifest &&
    !isComputer &&
    !custom
  ) {
    const message = `Unknown sub-agent "${agentKey}". Use general, explore, vision, verify, verify-detect, verify-manifest, computer, or a configured name from ~/.muonroi-cli/user-settings.json.`;
    return {
      kind: "short-circuit",
      result: {
        success: false,
        output: message,
        task: {
          agent: agentKey,
          description: request.description,
          summary: message,
        },
      },
    };
  }
  return {
    kind: "agent",
    agentKey,
    isExplore,
    isGeneral,
    isVision,
    isVerify,
    isVerifyDetect,
    isVerifyManifest,
    isComputer,
    subagents,
    custom,
  };
}

/** Read-only agents run in ask mode; every other worker in agent mode. */
export function workerChildMode(agentKey: string): AgentMode {
  return ASK_MODE_WORKER_AGENTS.has(agentKey) ? "ask" : "agent";
}

/** The first activity text shown for the worker. */
export function workerInitialDetail(agent: WorkerAgentKind): string {
  const { isExplore, isVerifyDetect, isVerifyManifest, isVerify, isComputer } = agent;
  return isExplore
    ? "Scanning the codebase"
    : isVerifyDetect
      ? "Detecting verification recipe"
      : isVerifyManifest
        ? "Creating verification manifest"
        : isVerify
          ? "Preparing verification pass"
          : isComputer
            ? "Preparing computer control pass"
            : "Planning delegated work";
}
