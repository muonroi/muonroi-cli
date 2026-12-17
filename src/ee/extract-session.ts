import type { ModelMessage } from "ai";
import { serializeConversation } from "../orchestrator/compaction.js";
import { getDefaultEEClient } from "./intercept.js";
import { buildScope, scopeLabel } from "./scope.js";

const USER_MSG_THRESHOLD = 5;
const EXTRACT_TIMEOUT_MS = 2000;
const TOOL_OUTPUT_MAX_CHARS = 500;

/**
 * Build a compacted transcript suitable for EE extraction.
 * Uses serializeConversation() as base (per D-01), then truncates
 * tool result bodies > 500 chars while keeping tool name + status (per D-02).
 */
export function buildExtractTranscript(messages: readonly ModelMessage[]): string {
  const serialized = serializeConversation(messages);
  // Truncate [Tool result] entries that exceed TOOL_OUTPUT_MAX_CHARS
  return serialized.replace(
    /(\[Tool result(?: from [^\]]+)?\]: )([\s\S]{500,}?)(?=\n\n\[(?:User|Assistant|Tool|System|Previous)|$)/g,
    (_, prefix, body) => `${prefix}${body.slice(0, TOOL_OUTPUT_MAX_CHARS)}... [truncated]`,
  );
}

/**
 * Extract session transcript to EE for learning.
 *
 * Called from Agent.cleanup() (cli-exit) and clearHistory() (cli-clear).
 * - D-06: Only counts user-role messages for threshold
 * - D-04: Uses 2s AbortSignal timeout
 * - D-05: All errors swallowed silently
 * - D-11: Debug logging only (console.debug)
 */
export async function extractSession(
  messages: readonly ModelMessage[],
  projectPath: string,
  source: "cli-exit" | "cli-clear",
  sessionId?: string | null,
): Promise<void> {
  try {
    // D-06: count user messages only
    const userMsgCount = messages.filter((m) => m.role === "user").length;
    if (userMsgCount < USER_MSG_THRESHOLD) return; // EXTRACT-04

    // D-01/D-02: compact transcript
    const transcript = buildExtractTranscript(messages);

    // Resolve scope for ecosystem-aware extraction
    const scope = await buildScope({ cwd: projectPath });

    // D-04: 2s hard deadline via signal override
    await getDefaultEEClient().extract(
      {
        transcript,
        projectPath,
        meta: {
          source,
          sessionId: sessionId ?? undefined,
          scope: scopeLabel(scope),
        },
      },
      AbortSignal.timeout(EXTRACT_TIMEOUT_MS),
    );

    // Trigger evolve after successful extraction — fire-and-forget
    getDefaultEEClient()
      .evolve("post-extract")
      .catch(() => {});

    // WRITE arm of the who-am-i loop — fire-and-forget. Mine the user's working style from
    // this transcript and persist it to experience-behavioral, which who-am-i-brain reads
    // back next session (READ arm). Deliberately NOT awaited: the classify is a ~9s brain
    // call and must not block cli-exit (same rationale as the async extract). It completes on
    // cli-clear (process stays alive) and is best-effort on cli-exit — style converges over
    // sessions, so a missed teardown is harmless. Fail-open, gated behind its own flag.
    void writeStyleSignalsFireAndForget(transcript);
  } catch {
    // D-05: swallow all errors silently
  }
}

/**
 * Fire-and-forget bridge from extractSession into the style WRITE arm. Kept separate so the
 * bridge/search imports stay lazy (only paid when a real session ends) and so every failure
 * mode — flag off, EE unreachable, classifier null, write error — degrades to a no-op.
 */
async function writeStyleSignalsFireAndForget(transcript: string): Promise<void> {
  try {
    const { isStyleExtractEnabled, writeStyleSignals } = await import("./extract-style.js");
    if (!isStyleExtractEnabled()) return;
    const { classifyViaBrain } = await import("./bridge.js");
    const { writeExperienceEE } = await import("./search.js");
    // No projectSlug: working style is a cross-repo property of the user, so style rules are
    // written GLOBAL (unscoped) — who-am-i-brain searches experience-behavioral broadly and a
    // repo-scoped style rule would be needlessly narrow. (Contrast the technical-lesson extract,
    // which IS repo-scoped because a bug fix is repo-specific.)
    await writeStyleSignals({ classifyViaBrain, writeExperience: writeExperienceEE }, transcript);
  } catch {
    // swallow — style extraction is strictly best-effort
  }
}
