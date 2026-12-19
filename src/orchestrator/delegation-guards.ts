/**
 * Delegation guards of an Agent (moved from orchestrator.ts, Agent split phase 2):
 * the provider-auth fan-out refusal, the parallel-limit refusal and the capacity note.
 * Each takes the registry read as a late-bound `list` (the Agent passes
 * `() => this.delegations.list()`) and the model id it judges.
 */

import { getModelInfo } from "../models/registry.js";
import { effectiveRateLimits } from "../providers/runtime.js";
import { maxParallelBackgroundAgents, parallelLimitRefusal, providerCapacityNote } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import type { DelegationManager } from "./delegations.js";
import { authFanoutRefusal } from "./worker-failure-recovery.js";

/** Reads the session's delegation records. */
export type ListDelegations = () => ReturnType<DelegationManager["list"]>;

/**
 * Refusal when a worker on this provider already failed authentication in this
 * session (typed `auth-failure` observation on its job record). Fail-open on an
 * unreadable delegation registry: the dispatch itself then reports any 401.
 */
export async function workerAuthFanoutRefusal(
  list: ListDelegations,
  modelId: string | undefined,
): Promise<string | null> {
  if (!modelId) return null;
  const provider = getModelInfo(modelId)?.provider;
  if (!provider) return null;
  try {
    const refusal = authFanoutRefusal(await list(), provider);
    if (refusal)
      logger.file("warn", "orchestrator", "Worker dispatch refused after provider auth failure", { provider });
    return refusal;
  } catch (err) {
    logger.warn("orchestrator", "worker auth fan-out check skipped", { error: String(err) });
    return null;
  }
}

/** Refusal text when starting one more background agent would exceed the parallel limit. */
export async function parallelDelegationRefusal(list: ListDelegations, modelId: string): Promise<string | null> {
  const info = getModelInfo(modelId);
  if (!info?.provider) return null;
  const max = maxParallelBackgroundAgents(effectiveRateLimits(info)?.concurrency);
  let running: number;
  try {
    running = (await list()).filter((d) => d.status === "running").length;
  } catch (err) {
    // Fail-open: an unreadable delegations dir must not block delegation —
    // the ledger still paces whatever starts.
    logger.warn("orchestrator", "parallel delegation check skipped", { error: String(err) });
    return null;
  }
  return running >= max ? parallelLimitRefusal(info.provider, running, max) : null;
}

/** Capacity warning for the provider this session's agents share, or null below its limit. */
export async function delegationCapacityNote(list: ListDelegations, modelId: string): Promise<string | null> {
  try {
    const info = getModelInfo(modelId);
    const limits = effectiveRateLimits(info);
    if (!info?.provider || !limits?.concurrency) return null;
    const running = (await list()).filter((d) => d.status === "running").length;
    return providerCapacityNote({ provider: info.provider, ...limits, agents: running + 1 });
  } catch (err) {
    logger.debug("orchestrator", "delegation capacity note skipped", { error: String(err) });
    return null;
  }
}
