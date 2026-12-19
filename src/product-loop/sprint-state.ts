/**
 * src/product-loop/sprint-state.ts
 *
 * What runSprint's steps share. Never imports ./sprint-runner.js: test files
 * replace that module wholesale (`vi.mock("../sprint-runner.js", () => ({ runSprint }))`),
 * so a step module that reached back into it would get the mock.
 */

import { logUIInteraction } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import type { DriverContext } from "./types.js";

/** The stages a sprint reports through `sprint-stage` events and `sprint_stage` UI rows. */
type SprintStageName = "planning" | "implementation" | "verification" | "judgment";

/**
 * Emit one event to the agent-mode runtime (`globalThis.__muonroiAgentRuntime`); a no-op
 * outside agent mode. Best-effort: a delivery failure must never fail a sprint, so it is
 * logged at debug level and dropped. It was six bare `catch {}` blocks in runSprint.
 */
export function emitAgentRuntimeEvent(event: { t: "event"; kind: string } & Record<string, unknown>): void {
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent(event);
  } catch (err) {
    logger.debug("orchestrator", `[sprint-runner] agent-runtime event "${event.kind}" was not delivered`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** A sprint stage's entry: the agent-runtime `sprint-stage` event, then its UI-interaction row. */
export function emitSprintStage(ctx: DriverContext, sprintN: number, stage: SprintStageName): void {
  emitAgentRuntimeEvent({ t: "event", kind: "sprint-stage", sprintIndex: sprintN, stage, runId: ctx.runId });
  logUIInteraction(ctx.sessionId, {
    subtype: "sprint_stage",
    data: { sprintIndex: sprintN, stage, runId: ctx.runId },
  });
}
