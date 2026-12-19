// One job: assemble a council's CouncilLLM — stamp the breadcrumb session, build the billing
// closure and the per-council call context, and delegate each call kind to its module
// (llm-generate, llm-debate, llm-research); re-exports the llm-* support API.
import type { BashTool } from "../tools/bash.js";
import type { AgentMode } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { addCouncilCallCost } from "./cost.js";
import { setBreadcrumbSession } from "./crash-breadcrumb.js";
import type { CouncilCallContext } from "./llm-call-context.js";
import { councilDebate } from "./llm-debate.js";
import { councilGenerate, councilGenerateStructured } from "./llm-generate.js";
import { councilResearch } from "./llm-research.js";
import { recordCouncilUsage } from "./llm-telemetry.js";
import {
  consumeBlockNotification,
  formatBlockedModelWarning,
  getBlockedModel,
  isModelBlocked as isModelBlockedInScope,
} from "./model-blocklist.js";
import type { CouncilLLM, CouncilStats } from "./types.js";

export {
  councilLlmTimeoutMs,
  councilPromptCacheSeed,
  ensureCouncilFactory,
  getCouncilFactoryDeadlineMs,
} from "./llm-runtime.js";

export {
  __testCollectStreamText,
  __testRecordCouncilProviderFailure,
  councilStreamLivenessReader,
  noteCouncilStreamDelta,
} from "./llm-stream.js";
export { recordCouncilUsage } from "./llm-telemetry.js";

export type { CouncilCandidateFailure } from "./llm-traced.js";
export { summarizeCandidateFailures, tracedAsync, tracedGenerate, tracedGenerateWithFallback } from "./llm-traced.js";

export function createCouncilLLM(
  bash: BashTool,
  mode: AgentMode,
  sessionId: string | undefined,
  stats: CouncilStats,
  onToolResult?: import("./types.js").CouncilToolEvidenceSink,
  /**
   * Prompt-cache identity, used ONLY for the `council:<id>:<model>` seed. A
   * detached council runs with `persistSession: false` (no `sessionId`), so the
   * host passes its `getPromptCacheSessionId()` here; it must never be used for
   * usage recording, logInteraction, model blocklist scope or breadcrumbs.
   */
  cacheSessionId?: string,
): CouncilLLM {
  // Stamp every subsequent breadcrumb with this session so a crash trail can be
  // tied back to the run in interaction_logs / usage_events.
  setBreadcrumbSession(sessionId);
  // FC3 — one paid call: the session usage row (when there is a session) AND the
  // per-council cost record, from the same usage. The cost record never depends on
  // a session id, so detached councils report their spend too.
  const billCouncilCall = (
    phase: string,
    modelId: string,
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
  ): void => {
    recordCouncilUsage(sessionId, modelId, usage);
    try {
      addCouncilCallCost(stats, phase, modelId, usage);
    } catch (err) {
      logger.error("orchestrator", "[council.cost] per-council cost accumulation failed", {
        phase,
        modelId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const ctx: CouncilCallContext = { bash, mode, sessionId, stats, onToolResult, cacheSessionId, billCouncilCall };
  return {
    councilStats: stats,
    isModelBlocked(modelId: string): boolean {
      return isModelBlockedInScope(sessionId, modelId);
    },
    takeModelBlockWarning(modelId: string): string | undefined {
      const info = getBlockedModel(sessionId, modelId);
      if (!info) return undefined;
      if (!consumeBlockNotification(sessionId, modelId)) return undefined;
      return formatBlockedModelWarning(info);
    },
    generate: (...args) => councilGenerate(ctx, ...args),
    generateStructured: (modelId, system, prompt, schema, signal, onUsage) =>
      councilGenerateStructured(ctx, modelId, system, prompt, schema, signal, onUsage),
    debate: (...args) => councilDebate(ctx, ...args),
    research: (...args) => councilResearch(ctx, ...args),
  };
}
