/**
 * One job: own the per-registry state every builtin tool builder shares — the
 * bash session, the mode/options, the tool set being assembled (one object,
 * mutated in place), the worker write scope, the task context, the read/write
 * ledger and the git-safety key.
 */

import type { ToolSet } from "ai";
import { TaskContext } from "../orchestrator/task-context.js";
import type { AgentMode } from "../types/index.js";
import type { BashTool } from "./bash.js";
import type { ToolRegistryOpts } from "./builtin-types.js";
import { FileTracker } from "./file-tracker.js";
import { WorkerWriteScope } from "./worker-write-scope.js";

export interface BuiltinToolContext {
  bash: BashTool;
  mode: AgentMode;
  opts?: ToolRegistryOpts;
  tools: ToolSet;
  boundWriteScope?: WorkerWriteScope;
  taskContext: TaskContext;
  fileTracker: FileTracker;
  gitSafetyKey: string;
}

export function createBuiltinToolContext(bash: BashTool, mode: AgentMode, opts?: ToolRegistryOpts): BuiltinToolContext {
  const boundWriteScope =
    opts?.boundWriteScope ??
    (opts?.writeScope !== undefined ? new WorkerWriteScope(bash.getCwd(), opts.writeScope) : undefined);
  const tools: ToolSet = {};
  const taskContext = opts?.taskContext ?? new TaskContext(opts?.sessionId ?? crypto.randomUUID(), bash.getCwd());
  // One tracker per tool registry instance — shared across read/write/edit
  // calls in this tool run. A rebuilt registry starts a fresh read/write ledger.
  const fileTracker = new FileTracker();
  // Git-safety state key. MUST be stable across createBuiltinTools() rebuilds
  // within one process — otherwise a failed-test record made before a registry
  // rebuild (askcard answer, sub-agent turn) would be invisible to the push
  // gate after the rebuild. Unlike resolveBashRepeatKey's anon fallback (which
  // intentionally generates a fresh key per instance to isolate repeat-reminder
  // state), we want the gate to PERSIST: use the real sessionId when present,
  // else a single process-stable key. Over-sharing here is the safe direction
  // (it can only over-block a push, never wrongly allow one).
  const gitSafetyKey =
    opts?.sessionId && opts.sessionId.length > 0 ? opts.sessionId : `__proc_default__:${process.pid}`;
  return { bash, mode, opts, tools, boundWriteScope, taskContext, fileTracker, gitSafetyKey };
}
