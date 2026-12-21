/** Persist and broadcast one billed call, then update cache diagnostics and session accounting. */
import { recordUsageEvent } from "../storage/index.js";
import type { UsageSource } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { ConversationState } from "./conversation-state.js";
import { lastPersistedSeq } from "./message-seq.js";
import type { ExecutionRole } from "./orchestration-policy.js";
import { applyUsageAccounting, type UsageAccountingInput } from "./usage-accounting.js";

type Usage = UsageAccountingInput["usage"];
export interface UsageHost {
  readonly session: { id: string } | null;
  readonly conversation: Pick<ConversationState, "seqs">;
  readonly _pilActive: boolean;
  readonly _pilEnrichmentDelta: number;
  readonly _lastProviderOptionsShape: string | null;
  readonly providerId: UsageAccountingInput["providerId"];
  readonly executionRole: ExecutionRole;
  readonly modelId: string;
  readonly ownsSessionCost: boolean;
  readonly _lastPromptBreakdown: Record<string, number> | null;
  resetMessageAttribution(): void;
  observeCacheBreak(usage: Usage, model: string): void;
}

export function recordAgentUsage(
  host: UsageHost,
  usage: Usage,
  source: UsageSource,
  model: string,
  providerOptionsShape?: string | null,
): void {
  if (host.session) {
    const pilActive = source === "message" ? host._pilActive : false;
    const enrichmentDelta = source === "message" ? host._pilEnrichmentDelta : 0;
    // Attribute usage to the most recent persisted message — this lets
    // per-prompt cost analysis work (was null hardcoded → impossible).
    const lastSeq = lastPersistedSeq(host.conversation.seqs());
    // Phase O1 — providerOptions shape (types only, no values) attached
    // to every usage event so post-mortem can answer "what provider
    // options did this billed call carry?". Prefer the explicitly-threaded
    // shape (correct per-event, immune to the clear + task interleaving);
    // fall back to the mutable field only when the caller passed nothing
    // (title / other), which is cleared below so they record null, not stale.
    const resolvedShape = providerOptionsShape !== undefined ? providerOptionsShape : host._lastProviderOptionsShape;
    recordUsageEvent(host.session.id, source, model, usage, lastSeq, pilActive, enrichmentDelta, resolvedShape);
    if (source === "message") {
      host.resetMessageAttribution();
    }
  }
  // Phase D — surfaced for harness E2E verification. Mirror the recorded usage
  // event onto the agent-mode sidechannel so spec processes can assert on
  // cacheReadTokens / cacheCreationTokens normalization without poking at the
  // child's sqlite. Best-effort, only fires when agent-mode runtime is set.
  try {
    const rt = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent?: (e: unknown) => void }
      | undefined;
    if (rt?.emitEvent) {
      const lastSeqForEvent = host.session ? lastPersistedSeq(host.conversation.seqs()) : null;
      rt.emitEvent({
        t: "event",
        kind: "usage",
        source,
        model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        messageSeq: lastSeqForEvent,
      });
    }
  } catch (err) {
    // best-effort: do not let sidechannel failures interrupt usage recording
    logger.debug("orchestrator", "recordUsage: agent-mode usage sidechannel emit failed", {
      source,
      model,
      error: (err as Error)?.message,
    });
  }
  if (source === "message") host.observeCacheBreak(usage, model);
  applyUsageAccounting({
    usage,
    source,
    model,
    providerId: host.providerId,
    displayModel: host.executionRole === "orchestrator" ? host.modelId : model,
    ownsSessionCost: host.ownsSessionCost,
    breakdown: source === "message" ? (host._lastPromptBreakdown ?? undefined) : undefined,
  });
}
