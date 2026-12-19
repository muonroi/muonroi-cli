/**
 * One job: decide where a user turn runs before it starts — directly, in a helper
 * sub-session, after a silent rotation, or as an /ideal entry. Runs the routing
 * classifier (owning a routing abort controller only while it classifies) and applies
 * reactive escalation from the previous turn's tool load. Moved from orchestrator.ts
 * (Agent split phase 3); reads and writes the Agent through the TurnHost.
 */

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { logger } from "../utils/logger.js";
import { shouldReactivelyEscalate } from "./reactive-delegation.js";
import type { TurnHost } from "./turn-host.js";

/** The route and the routing facts later steps of the turn read. */
export interface TurnRoute {
  routeAction: import("../pil/llm-classify.js").SubSessionAction;
  currentChars: number;
  threshold: number;
  isMockMode: boolean;
  forceClassify: boolean;
  /** No owner above this turn: it may release the abort controller after a watchdog kill. */
  isTopLevelTurn: boolean;
}

export async function decideTurnRoute(host: TurnHost, userMessage: string): Promise<TurnRoute> {
  const threshold = Number(process.env.MUONROI_SILENT_ROTATION_THRESHOLD) || 80000;
  const currentChars = host.estimateConversationChars();
  logger.debug("orchestrator", "Checking silent session rotation threshold", { currentChars, threshold });

  // 1. Run classifier to decide execution route
  breadcrumb("pre-stream.subSessionClassify.start", { sessionId: host.session?.id });
  let routeAction: import("../pil/llm-classify.js").SubSessionAction = "DIRECT_ANSWER";
  const isMockMode =
    process.argv.includes("--mock-llm") || !!(globalThis as any).__muonroiMockModel || process.env.NODE_ENV === "test";
  const forceClassify = process.env.MUONROI_FORCE_ROUTING_CLASSIFY === "1";

  // Routing can wait on provider pacing before MessageProcessor owns a turn.
  // Expose that wait to abort() without replacing a nested caller's controller.
  const ownsRoutingController = !host.abortController;
  // Only a top-level turn (no owner above it) may release the controller after a
  // watchdog kill; a nested turn shares its owner's controller and must not null it.
  const isTopLevelTurn = ownsRoutingController;
  if (isTopLevelTurn) host._steersInFlight = [];
  const routingController = host.abortController ?? new AbortController();
  if (ownsRoutingController) host.abortController = routingController;
  try {
    if (host.executionRole === "orchestrator" || (isMockMode && !forceClassify)) {
      // Name the actual reason: the orchestrator role (every TUI/headless main
      // session) never router-forks or silently rotates, regardless of
      // MUONROI_FORCE_ROUTING_CLASSIFY — a "mock/test mode" message here sent
      // a harness diagnosis down the wrong path.
      logger.debug("orchestrator", "Skipping sub-session routing classification", {
        reason: host.executionRole === "orchestrator" ? "orchestrator-role" : "mock-mode",
        executionRole: host.executionRole,
      });
    } else {
      try {
        const { classifySubSessionAction } = await import("../pil/llm-classify.js");
        // Feed the recent-conversation digest so the router can actually honour
        // its "decide based on the conversation history" contract — otherwise a
        // continuation ("ok làm phần đó đi") is judged in isolation and can be
        // mis-routed as a fresh/unrelated task. Passing contextInfo also turns
        // on the session-size metadata block the ROTATE_SESSION rule relies on.
        const routeResult = await classifySubSessionAction(
          host.modelId,
          userMessage,
          {
            currentChars,
            threshold,
            recentTurns: host._buildRecentTurnsSummary(),
          },
          routingController.signal,
        );
        if (routeResult) {
          routeAction = routeResult.action;
          logger.info("orchestrator", "Routing action selected for user message", {
            action: routeAction,
            confidence: routeResult.confidence,
            reason: routeResult.reason,
          });
        }
      } catch (err) {
        if (routingController.signal.aborted) {
          logger.debug("orchestrator", "Routing classification cancelled", {
            error: err instanceof Error ? err.message : String(err),
          });
        } else {
          logger.error("orchestrator", "Routing classification failed, falling back to DIRECT_ANSWER", {
            error: err,
          });
        }
      }
    }
    routingController.signal.throwIfAborted();
  } finally {
    if (ownsRoutingController && host.abortController === routingController) host.abortController = null;
  }
  breadcrumb("pre-stream.subSessionClassify.end", { sessionId: host.session?.id, routeAction });

  // Reactive escalation — override a DIRECT_ANSWER route (the router's blind
  // spot on read-heavy analysis, and its silent-degrade to DIRECT on classify
  // failure) when the PREVIOUS turn's observed tool load proves the session is
  // doing heavy multi-tool work. Deterministic, based on real execution, not a
  // prompt guess. Only rescues DIRECT_ANSWER — never hijacks a deliberate
  // ROTATE_SESSION. See reactive-delegation.ts.
  if (
    host.executionRole !== "orchestrator" &&
    routeAction === "DIRECT_ANSWER" &&
    shouldReactivelyEscalate(host._lastTurnToolChars)
  ) {
    logger.info("orchestrator", "Reactive escalation to sub-session (prior turn tool-heavy)", {
      prevTurnToolChars: host._lastTurnToolChars,
    });
    routeAction = "SPAWN_SUB_SESSION";
  }
  return { routeAction, currentChars, threshold, isMockMode, forceClassify, isTopLevelTurn };
}
