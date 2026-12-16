/**
 * src/orchestrator/dispatch-only-turn.ts
 *
 * S1b (cost control): a turn whose LAST step only launched background workers
 * ends without one more model call. Measured on session 63b5a05fece7 (flagship
 * orchestrator, $14.38): turn-closing text steps cost $4.46 (31%), largely a
 * full-context call that only narrates "I started job X; I'll wait". The
 * orchestrator contract already says "When only background jobs remain, end the
 * turn; each result wakes you" (orchestration-policy.ts), so the host ends the
 * turn itself and writes a truthful status line from the dispatch receipts.
 *
 * Fail closed: the turn continues (today's behaviour) unless EVERY tool call of
 * the last step is a `delegate`/`task` whose result is a host launch receipt
 * (`Delegation started: <id>` on its first line). Any other tool, a tool error,
 * a refusal, a foreground task result or an unparseable output keeps the model
 * in the loop. The caller adds the conditions that are not visible in the step
 * (orchestrator role, auto-wake on, TUI active, no pending worker question).
 */
import { parseDelegationStartedId } from "../utils/background-jobs.js";

/** Tools whose successful result can be a background launch receipt. */
const DISPATCH_TOOL_NAMES: ReadonlySet<string> = new Set(["delegate", "task"]);

/** The parts of an AI SDK step record this module reads. */
export interface DispatchStepLike {
  toolCalls?: ReadonlyArray<{ toolCallId?: string; toolName?: string }>;
  toolResults?: ReadonlyArray<{ toolCallId?: string; toolName?: string; output?: unknown }>;
  content?: ReadonlyArray<{ type?: string }>;
}

export interface StartedJob {
  id: string;
  /** Worker agent type from the receipt's `Agent:` line; null when absent. */
  agent: string | null;
}

/**
 * `MUONROI_END_TURN_AFTER_DISPATCH=0` (or false/off/no) restores the model's own
 * closing call after a dispatch-only step. On by default.
 */
export function isEndTurnAfterDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.MUONROI_END_TURN_AFTER_DISPATCH?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

/**
 * The jobs a step started when the step consists ONLY of successful background
 * dispatches; null otherwise (the turn must continue).
 */
export function dispatchOnlyStepJobs(step: DispatchStepLike | undefined): StartedJob[] | null {
  const calls = step?.toolCalls ?? [];
  if (calls.length === 0) return null;
  if ((step?.content ?? []).some((part) => part?.type === "tool-error")) return null;
  const jobs: StartedJob[] = [];
  for (const call of calls) {
    if (!call?.toolCallId || !call.toolName || !DISPATCH_TOOL_NAMES.has(call.toolName)) return null;
    const result = step?.toolResults?.find((r) => r?.toolCallId === call.toolCallId);
    if (!result || typeof result.output !== "string") return null;
    const lines = result.output.split(/\r?\n/);
    const firstLine = lines[0]?.trim() ?? "";
    const id = parseDelegationStartedId(firstLine);
    // The receipt line must be the whole first line: a foreground result or a
    // worker's text that merely quotes a receipt is not a launch.
    if (!id || firstLine !== `Delegation started: ${id}`) return null;
    const agent =
      lines
        .find((line) => line.startsWith("Agent: "))
        ?.slice("Agent: ".length)
        .trim() || null;
    if (!jobs.some((job) => job.id === id)) jobs.push({ id, agent });
  }
  return jobs;
}

/** Host-written turn end. Carries only receipt data (ids, agent types), never model text. */
export function buildDispatchStatusLine(jobs: readonly StartedJob[], vietnamese: boolean): string {
  const list = jobs.map((job) => (job.agent ? `\`${job.id}\` (${job.agent})` : `\`${job.id}\``)).join(", ");
  return vietnamese
    ? `Đã chạy nền: ${list}. Kết quả của từng việc sẽ tự đánh thức để tiếp tục; bạn có thể nhắn tiếp trong lúc chờ.`
    : `Started in the background: ${list}. Each result resumes the task when it finishes; you can keep talking meanwhile.`;
}
