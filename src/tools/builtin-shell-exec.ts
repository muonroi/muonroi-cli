/**
 * One job: run one bash command under the git effect guard, and give a BashTool
 * safety refusal the failure shape the tool-engine safety intercept reads.
 */

import { parseSafetyBlock } from "../orchestrator/safety-intercept.js";
import type { ToolResult } from "../types/index.js";
import type { BashTool } from "./bash.js";
import { beginGitEffectGuard, effectViolationMessage } from "./git-effect-guard.js";

/**
 * A BashTool safety refusal (`BLOCKED (<kind>): …` from prepareCommand) in the
 * shape the tool-engine intercept reads: a failure whose text starts with the
 * marker. Through toolResultText it became the string "ERROR: BLOCKED …", which
 * toToolResult reports as success and the anchored parseSafetyBlock never
 * matches — no approval askcard, and the model was told the call succeeded.
 */
export function bashSafetyBlock(result: ToolResult): { success: false; error: string } | undefined {
  if (result.success) return undefined;
  const text = result.error ?? result.output;
  return typeof text === "string" && parseSafetyBlock(text) ? { success: false, error: text } : undefined;
}

/**
 * Round 3 — EFFECT-BASED backstop for `autoCommit: false`. String-parsing a
 * shell command line for "does this write git history" is an arms race (see
 * git-safety.ts's `detectBlockedGitSubcommand` module comment); this wraps
 * EVERY `bash.execute()` call — including a pre-approved safety-override
 * retry, which skips every pre-execution gate — with a before/after ref
 * snapshot, regardless of how the command spelled "git". A violation
 * restores the ref(s) and turns the result into an error; the command's own
 * stdout/stderr is preserved so the model still sees what actually ran.
 *
 * Only pays the extra `git` subprocess calls when the project has disabled
 * auto-commit (lazy-imported — keeps the LSP-heavy auto-commit module off
 * the hot bash path when it is not needed, mirroring the G1 commit-gate
 * import below). `push` is NOT covered here — a push cannot be undone once a
 * remote has it, so it is still caught pre-execution by the string detector.
 */
export async function runBashWithEffectGuard(
  bash: BashTool,
  command: string,
  timeout: number,
  abortSignal: AbortSignal | undefined,
): Promise<ToolResult> {
  const { isAutoCommitDisabledByProject } = await import("../orchestrator/auto-commit.js");
  const guard = isAutoCommitDisabledByProject() ? beginGitEffectGuard(bash.getCwd()) : null;
  const result = await bash.execute(command, timeout, abortSignal);
  if (guard) {
    const violation = guard.finish();
    if (violation) {
      return { ...result, success: false, error: effectViolationMessage(violation) };
    }
  }
  return result;
}
