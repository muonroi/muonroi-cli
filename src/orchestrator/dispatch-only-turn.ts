/**
 * src/orchestrator/dispatch-only-turn.ts
 *
 * S1b (cost control): end the orchestrator turn without one more model call
 * when the model itself says its background dispatch is its last action.
 * Measured on session 63b5a05fece7 (flagship orchestrator, $14.38): turn-closing
 * text steps cost $4.46 (31%).
 *
 * R30: the host must NOT infer "finished" from the step's shape. On the real DB,
 * 38 of 53 dispatch-only steps (all calls delegate/task, all results launch
 * receipts) were followed by more tool work in the same turn (root-goal pin
 * updates, more dispatches, own reads while the worker ran, plan revalidation,
 * todo_write, delegation_read), and the rest by text that was often the turn's
 * real answer. So the turn ends host-side only on explicit intent: a dispatch
 * call carrying `endTurn: true` (schema in tools/builtin-worker-dispatch.ts, contract line in
 * orchestration-policy.ts). The model's same-step text is the visible answer.
 *
 * Fail closed: the turn continues (today's behaviour) unless the last step
 * carries that intent AND every tool call of it is a `delegate`/`task` whose
 * result is a host launch receipt (`Delegation started: <id>` on its first line).
 * Any other tool, a tool error, a refusal, a foreground task result or an
 * unparseable output keeps the model in the loop. The caller adds the conditions
 * not visible in the step (orchestrator role, auto-wake on, TUI active).
 */
import { parseDelegationStartedId, parseEnvFlag } from "../utils/background-jobs.js";

/** Tools whose successful result can be a background launch receipt. */
const DISPATCH_TOOL_NAMES: ReadonlySet<string> = new Set(["delegate", "task"]);

/** The parts of an AI SDK step record this module reads. */
export interface DispatchStepLike {
  toolCalls?: ReadonlyArray<{ toolCallId?: string; toolName?: string; input?: unknown }>;
  toolResults?: ReadonlyArray<{ toolCallId?: string; toolName?: string; output?: unknown }>;
  content?: ReadonlyArray<{ type?: string }>;
  /** Text the model wrote in this step (AI SDK StepResult.text). */
  text?: string;
}

export interface StartedJob {
  id: string;
  /** Worker agent type from the receipt's `Agent:` line; null when absent. */
  agent: string | null;
}

/**
 * `MUONROI_END_TURN_AFTER_DISPATCH=0` (or false/off/no) ignores `endTurn` and
 * always gives the model its closing call. On by default (it only honours the
 * model's own explicit request).
 */
export function isEndTurnAfterDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseEnvFlag(env.MUONROI_END_TURN_AFTER_DISPATCH) !== false;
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

/**
 * The explicit end-of-turn request: the step is dispatch-only with launch
 * receipts (see {@link dispatchOnlyStepJobs}) AND at least one of its dispatch
 * calls set `endTurn: true` (boolean). Returns the started jobs and the text the
 * model wrote in that step ("" when none); null = the turn continues.
 */
export function explicitEndTurnDispatch(
  step: DispatchStepLike | undefined,
): { jobs: StartedJob[]; text: string } | null {
  const requested = (step?.toolCalls ?? []).some(
    (call) => (call?.input as { endTurn?: unknown } | undefined)?.endTurn === true,
  );
  if (!requested) return null;
  const jobs = dispatchOnlyStepJobs(step);
  return jobs ? { jobs, text: step?.text ?? "" } : null;
}

/** Host-written turn end. Carries only receipt data (ids, agent types), never model text. */
export function buildDispatchStatusLine(jobs: readonly StartedJob[], vietnamese: boolean): string {
  const list = jobs.map((job) => (job.agent ? `\`${job.id}\` (${job.agent})` : `\`${job.id}\``)).join(", ");
  return vietnamese
    ? `Đã chạy nền: ${list}. Kết quả của từng việc sẽ tự đánh thức để tiếp tục; bạn có thể nhắn tiếp trong lúc chờ.`
    : `Started in the background: ${list}. Each result resumes the task when it finishes; you can keep talking meanwhile.`;
}
