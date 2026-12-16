import { randomUUID } from "node:crypto";
import type { StreamChunk } from "../types/index.js";
import { getLogContext, type LogScope, withLogContext } from "../utils/log-context.js";
import { logger } from "../utils/logger.js";
import type { Agent } from "./orchestrator.js";

type TurnStream = AsyncGenerator<StreamChunk, void, unknown>;

/**
 * A generator executes on each resume, not when constructed. Bind all three
 * iterator methods so the consumer (e.g. the TUI) stays outside the turn.
 * The public Agent generators call this lazily on their first next().
 */
export function withTurnLogging(
  agent: Pick<Agent, "getSessionId" | "getModel" | "getProviderId" | "getExecutionRole">,
  operation: string,
  stream: TurnStream,
): TurnStream {
  const parent = getLogContext();
  const sessionId = agent.getSessionId() ?? parent.sessionId;
  let scope: Readonly<LogScope> = {
    ...parent,
    operation,
    sessionId,
    parentSessionId: parent.sessionId && parent.sessionId !== sessionId ? parent.sessionId : parent.parentSessionId,
    parentTurnId: parent.turnId ?? parent.parentTurnId,
    turnId: randomUUID(),
    model: agent.getModel(),
    provider: agent.getProviderId(),
    executionRole: agent.getExecutionRole(),
  };
  const started = performance.now();
  let failed = false;
  let closed = false;
  withLogContext(scope, () => logger.file("info", "orchestrator", "Agent turn started"));

  function resume(step: () => ReturnType<TurnStream["next"]>) {
    return withLogContext(scope, async () => {
      try {
        const result = await step();
        // Rotation / helper forks can replace the active session mid-turn.
        scope = getLogContext();
        if (!result.done && result.value.type === "error") failed = true;
        if (result.done) {
          logger.file(failed ? "error" : "info", "orchestrator", "Agent turn ended", {
            outcome: failed ? "failed" : closed ? "closed" : "completed",
            elapsedMs: Math.round(performance.now() - started),
          });
        }
        return result;
      } catch (error) {
        logger.file("error", "orchestrator", "Agent turn failed", {
          error,
          elapsedMs: Math.round(performance.now() - started),
        });
        throw error;
      }
    });
  }

  return {
    next: (...args: [] | [unknown]) => resume(() => stream.next(...args)),
    throw: (error: unknown) => resume(() => stream.throw(error)),
    return: (value: void | PromiseLike<void>) => {
      closed = true;
      return resume(() => stream.return(value));
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  } as TurnStream;
}
