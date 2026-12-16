import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface LogScope {
  traceId?: string;
  turnId?: string;
  parentTurnId?: string;
  sessionId?: string;
  parentSessionId?: string;
  delegationId?: string;
  operation?: string;
  [key: string]: unknown;
}

const storage = new AsyncLocalStorage<LogScope>();
// Detached workers start new processes, outside the parent's async scope.
const worker = process.env.MUONROI_BACKGROUND_CHILD === "1";
const host: LogScope = {
  traceId: (worker && process.env.MUONROI_LOG_TRACE_ID) || randomUUID(),
  parentTurnId: worker ? process.env.MUONROI_LOG_PARENT_TURN_ID : undefined,
};

export function workerLogEnvironment(): NodeJS.ProcessEnv {
  const { traceId, turnId } = getLogContext();
  return { MUONROI_LOG_TRACE_ID: traceId, MUONROI_LOG_PARENT_TURN_ID: turnId };
}

// The executable owns one invocation per process. Concurrent turns use storage.run.
export function setLogHostContext(fields: Pick<LogScope, "operation" | "parentSessionId" | "delegationId">): void {
  Object.assign(host, fields);
}

export function getLogContext(): Readonly<LogScope> {
  return storage.getStore() ?? host;
}

export function withLogContext<T>(context: LogScope, fn: () => T): T {
  return storage.run({ ...getLogContext(), ...context }, fn);
}

export function updateLogContext(fields: LogScope): void {
  const current = storage.getStore();
  if (current) Object.assign(current, fields);
}
