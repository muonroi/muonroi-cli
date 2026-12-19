// One job: sync the local workflow state for a user turn and derive the
// turn's PIL values (chitchat flag, enriched message, enrichment delta) with
// their telemetry — phase-outcome drain, debug step, interaction-log rows.
// Moved from MessageProcessor.run (message-processor.ts) unchanged.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { getCachedAuthToken, getCachedServerBaseUrl } from "../ee/auth.js";
import { fireAndForgetPhaseOutcome } from "../ee/phase-outcome.js";
import * as phaseTracker from "../ee/phase-tracker.js";
import type { PipelineContext } from "../pil/types.js";
import { logInteraction } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import { isFlowNativeEnabled } from "../workflow/flags.js";
import { getFlowLoopHost } from "../workflow/loop-host.js";
import { readState, syncWorkflowContext } from "../workflow/workflow-engine.js";
import { shouldRunGate } from "./should-run-gate.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";
import type { PrepEnv } from "./turn-prep-env.js";

/** Sync the local workflow host/context when the native flow gate runs for this turn (fail-open). */
export function syncFlowWorkflow(deps: MessageProcessorDeps, pilCtx: PipelineContext): void {
  const cwd = deps.bash.getCwd();
  if (
    isFlowNativeEnabled() &&
    shouldRunGate(pilCtx, () => {
      try {
        return readState(cwd).phase;
      } catch (err) {
        // Missing/corrupt .planning state is the normal "no active run" case, not an error.
        console.error(
          `[pil-gate] readState failed while checking resume phase (treating as no active run): ${(err as Error).message}`,
        );
        return null;
      }
    })
  ) {
    // Local workflow synchronization only. Background PIL cannot change depth or gate state.
    try {
      const sessionModel = deps.session?.model ?? deps.modelId;
      const depth = pilCtx.modelDepthTier ?? "standard";
      getFlowLoopHost().ensureHost(cwd, sessionModel);
      syncWorkflowContext(cwd, sessionModel, depth);
    } catch (err) {
      logger.error("orchestrator", "Local workflow synchronization failed", { error: String(err), cwd });
    }
  }
}

/** The PIL-derived values the rest of the turn reads. */
export interface PilTurnValues {
  readonly isChitchat: boolean;
  readonly enrichedMessage: string;
  readonly _pilEnrichmentDeltaSnapshot: number;
}

/** Derive the turn's PIL values and write their telemetry (phase outcome, debug step, PIL rows). */
export async function derivePilTurnValues(
  env: PrepEnv,
  userMessage: string,
  pilCtx: PipelineContext,
  _pilStart: number,
): Promise<PilTurnValues> {
  const { deps, sessionIdForBreadcrumbs: _sessionIdForBreadcrumbs } = env;
  const { on: _debugOn, steps: _debugSteps } = env.debug;
  // Cheap signal forwarded from PIL Layer 1 — true when input is greeting /
  // small-talk (≤10 chars + ≤2 words OR brain-classified "none"). Used to
  // skip the MCP tool catalog, which dominates input tokens (~20K) and is
  // useless for "hi" / "ok" / "thanks".
  const isChitchat = pilCtx.intentKind === "chitchat";
  let enrichedMessage = pilCtx.enriched;
  if (pilCtx.fallbackReason) {
    // Surface PIL degradation to the model so it can calibrate trust in
    // routing, taskType, and any injected directives. Without this the
    // agent has no idea the 200ms fast-path or discovery timeout fired.
    enrichedMessage = `[PIL fallback: ${pilCtx.fallbackReason} — classification/routing may be inaccurate or layers skipped; using raw input.]\n\n${enrichedMessage}`;
  }
  deps.setPilActive(pilCtx.taskType !== null);
  deps.setPilEnrichmentDelta(
    pilCtx.metrics?.suffixInstructionTokens ?? Math.round(((enrichedMessage ?? "").length - userMessage.length) / 4),
  );
  const _pilEnrichmentDeltaSnapshot =
    pilCtx.metrics?.suffixInstructionTokens ?? Math.round(((enrichedMessage ?? "").length - userMessage.length) / 4);

  // P1 Item 3 wiring: phase-boundary detection. setPhase returns a snapshot
  // of the prior phase iff the phase NAME just changed. We classify the
  // outcome (pass/fail/abandoned/null) and fire phase-outcome to the EE
  // server when there is a high-SNR verdict. Endpoint is feature-flagged
  // server-side; 404 is silently swallowed by the client wrapper.
  try {
    const drained = phaseTracker.setPhase(pilCtx.flowPhase ?? null);
    if (drained && drained.principleRefs.length > 0 && deps.session?.id) {
      const outcome = phaseTracker.classifyOutcome(drained);
      if (outcome) {
        fireAndForgetPhaseOutcome(
          {
            sessionId: deps.session.id,
            phaseName: drained.phaseName,
            outcome,
            toolEventIds: drained.principleRefs,
            evidence: {
              durationMs: drained.endedAt - drained.startedAt,
              toolCount: drained.toolCount,
              cwd: deps.bash.getCwd(),
              ...(drained.verifyResult ? { verifyResult: drained.verifyResult } : {}),
              ...(drained.aborted ? { aborted: true } : {}),
              ...(drained.abortReason ? { abortReason: drained.abortReason } : {}),
            },
          },
          {
            ...(getCachedServerBaseUrl() ? { baseUrl: getCachedServerBaseUrl()! } : {}),
            ...(getCachedAuthToken() ? { authToken: getCachedAuthToken()! } : {}),
          },
        );
      }
    }
  } catch {
    /* fail-open: phase-outcome must never block a turn */
  }

  if (_debugOn) {
    const appliedLayers = pilCtx.layers?.filter((l) => l.applied).map((l) => l.name) ?? [];
    _debugSteps.push({
      name: "Background PIL preparation",
      duration_ms: Date.now() - _pilStart,
      input_summary: `"${userMessage.slice(0, 60)}${userMessage.length > 60 ? "..." : ""}"`,
      output_summary: `task=${pilCtx.taskType ?? "none"} domain=${pilCtx.domain ?? "none"} layers=[${appliedLayers.join(",")}]`,
      tokens_saved: _pilEnrichmentDeltaSnapshot > 0 ? _pilEnrichmentDeltaSnapshot : undefined,
    });
  }

  // Interaction log: PIL classification
  breadcrumb("pre-stream.pilInteractionLog.start", { sessionId: _sessionIdForBreadcrumbs });
  try {
    if (deps.session) {
      const pilDurationMs = Date.now() - _pilStart;
      // BUG-B telemetry — hash the raw user message so post-hoc queries can
      // detect Layer 1 classifier drift on identical inputs within a session.
      const { createHash } = await import("node:crypto");
      const _userMsgSha8 = createHash("sha1").update(userMessage).digest("hex").slice(0, 8);
      logInteraction(deps.session.id, "pil", {
        eventSubtype: "background-start",
        durationMs: pilDurationMs,
        data: {
          userMsgSha8: _userMsgSha8,
          userMsgPreview: userMessage.slice(0, 60),
          layers: pilCtx.layers?.filter((l) => l.applied).map((l) => l.name) ?? [],
          fullLayers: pilCtx.layers?.map((l) => ({ name: l.name, applied: l.applied, delta: l.delta })) ?? [],
          layerCount: pilCtx.layers?.length ?? 0,
          layerTimings: pilCtx.metrics?.layerTimings ?? null,
          domain: pilCtx.domain,
          confidence: pilCtx.confidence,
          outputStyle: pilCtx.outputStyle,
          intentKind: pilCtx.intentKind ?? null,
          mcpSkipped: isChitchat,
          fallbackReason: pilCtx.fallbackReason ?? null,
          eeMode: (await import("../ee/client-mode.js")).getCachedEEClientMode()?.mode ?? "unknown",
        },
      });
      logInteraction(deps.session.id, "user_message", {
        data: {
          raw_length: userMessage.length,
          enriched_length: enrichedMessage.length,
          taskType: pilCtx.taskType,
          intentKind: pilCtx.intentKind ?? null,
          confidence: pilCtx.confidence,
          pilActive: pilCtx.taskType !== null,
        },
      });
    }
  } catch {
    /* fail-open */
  }
  breadcrumb("pre-stream.pilInteractionLog.end", { sessionId: _sessionIdForBreadcrumbs });
  return { isChitchat, enrichedMessage, _pilEnrichmentDeltaSnapshot };
}
