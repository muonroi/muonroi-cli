// One job: run the hooks and readiness waits that precede a user turn — flow
// readiness, OAuth provider upgrade, the once-per-process SessionStart hook
// (its notice is yielded to the UI and mirrored for the model as one tagged
// system message), UserPromptSubmit, and background-job notifications — each
// inside its own pre-stream breadcrumb phase. Moved from MessageProcessor.run
// (message-processor.ts) unchanged.

import type { SessionStartHookInput, UserPromptSubmitHookInput } from "../hooks/types";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { preStreamPhase } from "./pre-stream-phase.js";
import { formatSessionStartHookNotice, SESSION_START_SYSTEM_TAG } from "./session-start-notice.js";
import type { TurnEnv } from "./turn-prep-env.js";

/** Runs the pre-stream hooks for one user turn; yields only the SessionStart notice. */
export async function* runPreStreamHooks(
  env: TurnEnv,
  userMessage: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { deps, signal, sessionIdForBreadcrumbs: _sessionIdForBreadcrumbs } = env;
  // Ensure flow run is ready before processing (fail-open).
  await preStreamPhase(
    "flowReady",
    _sessionIdForBreadcrumbs,
    () => deps.flowReady?.catch(() => {}) ?? Promise.resolve(),
  );

  // Upgrade to OAuth-backed provider on first turn if tokens are available.
  await preStreamPhase("initOAuthProvider", _sessionIdForBreadcrumbs, () =>
    deps.initOAuthProvider().catch((err: unknown) => {
      // Fail-open: the turn proceeds on the constructor provider (it then fails
      // locally with the normal missing-key error if there is none).
      logger.debug("orchestrator", "[message-processor] initOAuthProvider failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }),
  );

  if (!deps.getSessionStartHookFired()) {
    deps.setSessionStartHookFired(true);
    const isResume = deps.messages.length > 0;
    const sessionStartInput: SessionStartHookInput = {
      hook_event_name: "SessionStart",
      source: isResume ? "resume" : "startup",
      session_id: deps.session?.id,
      cwd: deps.bash.getCwd(),
    };
    const sessionStartResult = await preStreamPhase("sessionStartHook", _sessionIdForBreadcrumbs, () =>
      deps.fireHook(sessionStartInput, signal).catch(() => ({
        blocked: false,
        blockingErrors: [] as Array<{ command: string; stderr: string }>,
        preventContinuation: false,
        additionalContexts: [] as string[],
        results: [] as import("../hooks/types.js").HookResult[],
      })),
    );
    // Inject the hook's stdout/additionalContext into THIS turn's stream
    // immediately — before PIL/routing decides DIRECT_ANSWER vs a tool
    // turn. A no-tool DIRECT_ANSWER turn never reaches the PreToolUse
    // content-yield path (tool-engine.ts), so without this the very first
    // reply of a session could never show a SessionStart hook's output
    // (e.g. a project's own onboarding briefing script).
    const _sessionStartContexts = (sessionStartResult?.additionalContexts ?? []).filter((ctx) => !!ctx?.trim());
    // Round 12 (F2/G14): rendered as ONE bounded, clearly-tagged notice
    // block (see `formatSessionStartHookNotice`'s doc comment) instead of
    // one bare content chunk per raw context string — a distinct
    // system/notice item in the log, not indistinguishable assistant
    // prose, and never unbounded regardless of what the hook script prints.
    const _sessionStartNotice = formatSessionStartHookNotice(_sessionStartContexts);
    if (_sessionStartNotice) {
      yield { type: "content", content: `${_sessionStartNotice}\n` };
    }
    // Parity fix: the yield-loop above is UI-only — same gap as the
    // EE-guidance/recall-nudge system-message injections elsewhere in this
    // function (search "the model can actually see" in this file). Without
    // also pushing this into `deps.messages`, the MODEL never learns the
    // hook already ran: measured live, the model's own reasoning noted "a
    // system note about session start" and then tried to re-run the hook's
    // command itself on a turn that had no tools, leaking raw tool-call
    // markup as its answer. Claude Code's own SessionStart hooks give the
    // model `additionalContext` worded so it knows the content was already
    // shown — mirrored here as a `system` message, once per session (same
    // guard as the display loop above), ordered before this turn's own
    // user message so it reads as prior context, not a reply to ask about.
    if (_sessionStartNotice) {
      // Round 2 (G1 HIGH): REPLACE, don't append — a `--resume` process
      // rehydrates the persisted transcript first, so a tagged message
      // from a PRIOR process may already be sitting in `deps.messages`.
      // Remove it (with its seq) before appending the fresh one.
      const _priorTaggedIdx = deps.messages.findIndex(
        (m) => m.role === "system" && typeof m.content === "string" && m.content.startsWith(SESSION_START_SYSTEM_TAG),
      );
      if (_priorTaggedIdx !== -1) {
        deps.conversation.removeAt(_priorTaggedIdx);
      }
      deps.conversation.append(
        {
          role: "system",
          content: `${SESSION_START_SYSTEM_TAG} — already shown to the user verbatim above; do not re-run it or repeat it\n${_sessionStartNotice.slice(SESSION_START_SYSTEM_TAG.length + 1)}`,
        },
        null,
      );
    }
  }

  const promptInput: UserPromptSubmitHookInput = {
    hook_event_name: "UserPromptSubmit",
    user_prompt: userMessage,
    session_id: deps.session?.id,
    cwd: deps.bash.getCwd(),
  };
  await preStreamPhase("userPromptSubmitHook", _sessionIdForBreadcrumbs, () =>
    deps.fireHook(promptInput, signal).catch(() => {}),
  );

  await preStreamPhase("consumeBackgroundNotifications", _sessionIdForBreadcrumbs, () =>
    deps.consumeBackgroundNotifications(),
  );
}
