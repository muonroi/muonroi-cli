/**
 * One job: the `bash` tool — empty-command streak, worker ownership refusal,
 * the safety-approval override, the pre-execution guards, the background
 * branch, the sleep-poll refusal, the canonical-repeat reminder, push-gate
 * recording and the run_id footer.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { canonicalizeBashCommand } from "../orchestrator/tool-args-hash.js";
import { longestSleepSeconds, SLEEP_POLL_THRESHOLD_SECONDS, sleepPollRefusal } from "../utils/background-jobs.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { formatResult, toolResultText, truncateOutput } from "./builtin-output.js";
import { bashSafetyBlock, runBashWithEffectGuard } from "./builtin-shell-exec.js";
import { runBashPreflight } from "./builtin-shell-preflight.js";
import { getBashRepeatState, getSafetyApprovedMap, resolveBashRepeatKey } from "./builtin-shell-state.js";
import { nextGitSafetySeq, recordBashRun, recordCommandOutcome } from "./git-safety.js";
import { workerProcessRefusal } from "./worker-process-boundary.js";

const WORKER_COMMAND_PREVIEW_CHARS = 8_000;

export function buildBashTool(ctx: BuiltinToolContext): Tool {
  const { bash, opts, gitSafetyKey } = ctx;
  // bash — every foreground call goes through here. We track the LAST
  // canonical command + runId in SESSION-SCOPED state so we can inject a
  // reminder when the model issues another bash call that canonicalizes to
  // the same shape (e.g. `bunx vitest run | tail` followed by
  // `bunx vitest run | head` — both canonicalize to `bunx vitest run`).
  // The reminder rides on the tool_result of the SECOND call, which the
  // model is forced to read before its next step — far stronger signal
  // than a system-prompt rule it can attention-decay past.
  //
  // Phase 4R: state was previously a per-closure local; now it lives on a
  // process-global Map keyed by sessionId so a registry rebuild between
  // user turns / askcards no longer wipes it. See getBashRepeatState().
  const repeatState = getBashRepeatState();
  const repeatKey = resolveBashRepeatKey(opts?.sessionId);
  // Per-session empty-bash streak counter: escalates from guidance (strike 1-2)
  // to hard block (strike 3+) so a cheap model that repeatedly emits `bash: {}`
  // cannot loop indefinitely (live: deepseek session bf58d0f46b51 — 8+ empty calls).
  const _emptyBashStreak = new Map<string, number>();

  return dynamicTool({
    description:
      "Execute a shell command. Output is automatically cached — every call returns a " +
      "run_id you can re-query via bash_output_get(run_id, mode=tail|head|grep|lines). " +
      "Use returned output directly when sufficient; retrieve missing slices only when needed. " +
      "Keep full build/test/failure output by running unfiltered and inspecting the cache. Focused read-only pipes are allowed when the filtered output is the intended result; the cache retains only what the command emits. Preserve failure exit codes. Batch known independent checks; sequence dependent actions. Set background=true for long-running processes (dev servers, watchers). " +
      'Avoid nesting double-quotes inline for database queries/scripts (e.g. executing raw SQL via `sqlite3 db "SELECT..."`) since they can fail parsing in shell environments; write query scripts to a temporary file first and run them.',
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to execute" },
        timeout: { type: "number", description: "Timeout in milliseconds (default: 30000)" },
        background: { type: "boolean", description: "Run in background (returns process ID)" },
      },
      required: ["command"],
    }),
    // Phase 8 — safety-blocked commands queue, keyed by sessionId + toolCallId.
    // When the orchestrator intercepts a blocked result, the approval handler
    // stores the approved command here so bash.execute() can retry it.
    // `abortSignal` is part of the AI SDK's ToolCallOptions and streamText is
    // called with one (src/orchestrator/stream-runner.ts). It was missing from
    // this type, so every `bash.execute()` below dropped it and BashTool never
    // registered its `onAbort` — the turn watchdog's abort could not kill a
    // running child at all. Sessions 7ec700df5589 / d22397a9e47d: a `bun test` +
    // `bun run typecheck` child outlived the CLI by 24h burning 16.5h of CPU.
    execute: async (
      input: any,
      extra?: { toolCallId?: string; messages?: ReadonlyArray<unknown>; abortSignal?: AbortSignal },
    ) => {
      // Corrective guard for malformed calls: a cheap model sometimes emits a
      // bash call with a missing / empty `command` (live: deepseek sent `{}`
      // repeatedly until the loop-guard fired). Passing undefined to
      // bash.execute() throws an opaque TypeError that doesn't steer the model
      // to self-correct, and a whitespace command "succeeds" with no output —
      // both look like progress and feed the loop. Return a crisp instruction
      // so the next step supplies a real command instead of repeating.
      if (typeof input.command !== "string" || input.command.trim() === "") {
        // Track empty-bash streak per session; escalate from guidance to hard block.
        const _ebKey = gitSafetyKey ?? "no-session";
        let _eb = _emptyBashStreak.get(_ebKey) ?? 0;
        _eb++;
        _emptyBashStreak.set(_ebKey, _eb);
        if (_eb >= 3) {
          // NOTE: this text deliberately names NO other tool. The previous
          // wording ("use read_file, grep, or other tools instead") redirected
          // a confused sub-agent into the two tools that had no arg guard at
          // all, and every call from step 103 to 175 was malformed.
          return (
            'BLOCKED (empty-bash): the `bash` tool has been called with an empty/missing "command" 3+ times in a row. ' +
            "Bash is now DISABLED for the remainder of this session. Do not retry it. " +
            "State the blocker in plain text and continue with what you already know; the CLI will enable it again on the next turn."
          );
        }
        if (_eb >= 2) {
          return (
            'BLOCKED (empty-bash): ERROR (2nd consecutive empty bash call): the `bash` tool requires a non-empty "command" string ' +
            "but this is the 2nd call in a row with empty arguments. One more empty call will BLOCK bash for the session. " +
            'Provide a real command, e.g. {"command":"ls -la"}.'
          );
        }
        return 'BLOCKED (empty-bash): the `bash` tool requires a non-empty "command" string, but the call had empty arguments. Provide the shell command to run, e.g. {"command":"ls -la"}.';
      }
      // Reset the empty-bash streak on any successful command.
      _emptyBashStreak.delete(gitSafetyKey ?? "no-session");

      const cmd = typeof input.command === "string" ? input.command : "";

      // Ownership restrictions are not safety approvals; enforce before overrides.
      const workerRefusal = opts?.executionRole === "worker" ? workerProcessRefusal(cmd) : undefined;
      if (workerRefusal) return workerRefusal;

      // Safety override check: approval is granted after a blocked call, but
      // the model's retry receives a new toolCallId. Match by id first, then
      // by exact command so allow-once survives the retry boundary.
      const _approvedMap = getSafetyApprovedMap();
      const _approvalKey =
        extra?.toolCallId && _approvedMap.has(extra.toolCallId)
          ? extra.toolCallId
          : [..._approvedMap.entries()].find(([, approval]) => approval.command === cmd)?.[0];
      const _approvalEntry = _approvalKey ? _approvedMap.get(_approvalKey) : undefined;
      if (_approvalEntry) {
        if (_approvalEntry.kind === "once") {
          _approvedMap.delete(_approvalKey!);
        }
        const result = await runBashWithEffectGuard(bash, input.command, input.timeout ?? 30000, extra?.abortSignal);
        return formatResult(result);
      }

      const preflight = await runBashPreflight(ctx, cmd);
      if (typeof preflight === "string") return preflight;
      const { pushGate } = preflight;

      const isLongRunning = (c: string): boolean => {
        const lower = c.toLowerCase().trim();
        return (
          /\bvite\b/.test(lower) ||
          /\bnodemon\b/.test(lower) ||
          /\bwebpack-dev-server\b/.test(lower) ||
          /\bnext\s+dev\b/.test(lower) ||
          /\bwatch\b/.test(lower) ||
          /--watch\b/.test(lower) ||
          /\b-w\b/.test(lower) ||
          /\bdev-server\b/.test(lower) ||
          /\blive-server\b/.test(lower) ||
          /\bhttp-server\b/.test(lower)
        );
      };

      if (input.background || isLongRunning(cmd)) {
        const result = await bash.startBackground(input.command);
        return bashSafetyBlock(result) ?? formatResult(result);
      }
      // A long foreground sleep while background jobs run is the agent waiting
      // on them — which keeps the turn "running" and locks the user out for the
      // whole job. Refuse it; the job's completion wakes the agent instead.
      const sleepSeconds = longestSleepSeconds(cmd);
      if (sleepSeconds >= SLEEP_POLL_THRESHOLD_SECONDS && (await bash.hasRunningBackgroundJobs())) {
        return formatResult({ success: false, output: sleepPollRefusal(sleepSeconds) });
      }
      // 3-3: compute canonical form BEFORE running so we can attach an
      // inline reminder if it matches the previous bash call.
      const canonical = cmd ? canonicalizeBashCommand(cmd) : "";
      const entry = repeatState.get(repeatKey) ?? { lastCanonical: null, lastRunId: null };
      const repeatedIntent = canonical !== "" && canonical === entry.lastCanonical && entry.lastRunId !== null;
      const prevRunId = entry.lastRunId;

      const runCwd = bash.getCwd();
      const runStartSeq = nextGitSafetySeq();
      const result = await runBashWithEffectGuard(bash, input.command, input.timeout ?? 30000, extra?.abortSignal);
      const commandText = toolResultText(result);
      const workerRun = opts?.executionRole === "worker" && result.bashRunId;
      const toolCallId = extra?.toolCallId;
      const retained =
        workerRun &&
        toolCallId &&
        commandText.length > WORKER_COMMAND_PREVIEW_CHARS &&
        opts?.retainWorkerBashOutput?.(toolCallId, commandText);
      const preview = workerRun
        ? truncateOutput(
            commandText,
            WORKER_COMMAND_PREVIEW_CHARS,
            retained
              ? `retrieve_tool_result(tool_call_id=${JSON.stringify(toolCallId)})`
              : "use bash_output_get with the run ID below",
          )
        : truncateOutput(commandText);
      const formatted = pushGate?.warning ? `${preview}\n\n[git-safety warning: ${pushGate.warning}]` : preview;

      // Record verification outcome so a later `git push` can be gated on it.
      recordCommandOutcome(gitSafetyKey, canonical, result.success);
      recordBashRun(gitSafetyKey, runCwd, cmd, result.success, runStartSeq);
      const safetyBlock = bashSafetyBlock(result);
      if (safetyBlock) return safetyBlock;

      // Update last-canonical state AFTER we compared, so the current call's
      // runId becomes the comparison target for the next one. Session-scoped
      // map persists across createBuiltinTools() rebuilds (Phase 4R).
      if (result.bashRunId) {
        repeatState.set(repeatKey, { lastCanonical: canonical, lastRunId: result.bashRunId });
      }

      // 3-3 reminder rides on the tool_result of the SECOND+ same-intent
      // bash call. Cheap models that ignored the system-prompt rule still
      // see this — it's inside the actual tool output they parse next step.
      const reminder = repeatedIntent
        ? `\n\n[reminder: previous bash call had the same canonical intent and produced run_id=${prevRunId}. Use bash_output_get("${prevRunId}", mode=tail|head|grep|lines) to slice the cached output instead of re-running.]`
        : "";

      // 3-1: ALWAYS surface the run_id footer (no truncation gate). The
      // previous gate created a Catch-22 — when the model used `| tail -40`,
      // exec captured only ~5K, totalChars stayed below MAX_TOOL_OUTPUT_CHARS,
      // footer never fired, model never learned the cache existed. The hint
      // about bash_output_get fires only when the cached output is large
      // enough that slicing makes sense (>= 4K chars).
      if (result.bashRunId) {
        const chars = result.bashTotalChars ?? 0;
        const hint =
          chars >= 4_000
            ? ` — ${chars} chars cached; use bash_output_get(run_id, mode=tail|head|grep|lines) to re-query`
            : "";
        return `${formatted}\n\n[bash_run_id: ${result.bashRunId}${hint}]${reminder}`;
      }
      return formatted;
    },
  });
}
