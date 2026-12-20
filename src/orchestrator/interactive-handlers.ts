/**
 * One job: ask the human through the handler the UI registered — tool approval, the
 * tool-loop cap, a safety override, an ask_user card — failing closed when there is no
 * handler, the turn is aborted or the handler crashes, and holding both watchdogs open
 * while the human decides (interactive-pause.ts). Moved from orchestrator.ts (Agent split
 * phase 3); the handlers live in InteractiveHandlerRegistry below (phase 4), read at call time.
 */

import { logger } from "../utils/logger.js";
import type { AskUserAskInfo } from "./ask-user.js";
import { ASK_USER_DISMISSED } from "./ask-user.js";
import { beginInteractivePause, endInteractivePause } from "./interactive-pause.js";
import type { SafetyOverrideAskInfo, SafetyOverrideVerdict } from "./safety-askcard.js";
import type { ToolApprovalAskInfo, ToolApprovalVerdict } from "./tool-approval.js";
import type { ToolLoopCapAsk, ToolLoopCapAskInfo } from "./tool-loop-cap.js";

/** The UI-registered handlers, read at call time (late-bound Agent fields). */
export interface InteractiveHandlerHost {
  readonly _toolApprovalHandler:
    | ((info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<"allow" | "deny">)
    | null;
  readonly _toolLoopCapHandler: ToolLoopCapAsk | null;
  readonly _safetyOverrideHandler: ((block: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>) | null;
  readonly _askUserHandler: ((info: AskUserAskInfo) => Promise<string>) | null;
}

export async function askToolApproval(
  host: InteractiveHandlerHost,
  info: ToolApprovalAskInfo,
  signal?: AbortSignal,
): Promise<ToolApprovalVerdict> {
  const h = host._toolApprovalHandler;
  if (!h || signal?.aborted) {
    logger.warn("orchestrator", "askToolApproval: no approval decision possible — not running the tool", {
      toolName: info.toolName,
      toolCallId: info.toolCallId,
      reason: h ? "turn aborted" : "no approval handler registered",
    });
    return "no-approver";
  }
  // Hold both watchdogs open while the human decides (see interactive-pause.ts).
  beginInteractivePause();
  try {
    return await h(info, signal);
  } catch (err) {
    logger.error("orchestrator", "askToolApproval handler crashed — not running the tool", {
      toolName: info.toolName,
      toolCallId: info.toolCallId,
      error: err,
    });
    return "no-approver";
  } finally {
    endInteractivePause();
  }
}

export async function askToolLoopContinue(
  host: InteractiveHandlerHost,
  info: ToolLoopCapAskInfo,
): Promise<"continue" | "stop"> {
  const h = host._toolLoopCapHandler;
  if (!h) return "stop";
  try {
    return await h(info);
  } catch (err) {
    logger.error("orchestrator", "askToolLoopContinue crashed", { error: err });
    return "stop";
  }
}

export async function askSafetyOverride(
  host: InteractiveHandlerHost,
  info: SafetyOverrideAskInfo,
): Promise<SafetyOverrideVerdict> {
  const h = host._safetyOverrideHandler;
  if (!h) {
    logger.warn(
      "orchestrator",
      `askSafetyOverride called but no handler registered — blocking ${info.kind}: ${info.reason}`,
    );
    return { action: "block" };
  }
  try {
    return await h(info);
  } catch (err) {
    logger.error("orchestrator", "askSafetyOverride crashed", { error: err });
    return { action: "block" };
  }
}

export async function askUser(host: InteractiveHandlerHost, info: AskUserAskInfo): Promise<string> {
  const h = host._askUserHandler;
  if (!h) {
    logger.warn("orchestrator", "askUser called but no handler registered — returning dismissed sentinel");
    return ASK_USER_DISMISSED;
  }
  // Hold both watchdogs open while the human answers (see interactive-pause.ts).
  beginInteractivePause();
  try {
    return await h(info);
  } catch (err) {
    logger.error("orchestrator", "askUser crashed", { error: err });
    return ASK_USER_DISMISSED;
  } finally {
    endInteractivePause();
  }
}

/**
 * The handlers the UI registers at startup, one per kind of human question. Unset means
 * headless: each ask above fails closed. Moved from orchestrator.ts (Agent split phase 4).
 */
export class InteractiveHandlerRegistry implements InteractiveHandlerHost {
  // Tool-loop cap handler — set by the UI (app.tsx) at startup. Invoked from
  // the message-processor streamText loop when stepCount reaches the current
  // cap. The UI surfaces an askcard ("Continue +50? / Stop and answer") and
  // resolves with the verdict. When unset, the loop stops gracefully — no
  // hard-throw, matches the user-friendly behaviour we promised.
  _toolLoopCapHandler: ToolLoopCapAsk | null = null;

  setToolLoopCapHandler(fn: ToolLoopCapAsk | null): void {
    this._toolLoopCapHandler = fn;
  }

  // Safety-override handler — set by the UI (app.tsx) at startup. Invoked
  // from the message-processor tool-result pipeline when a safety block
  // (catastrophic, dangerous, git-safety, empty-bash) is detected. The UI
  // surfaces an askcard ("Allow once / Allow session / Block") and resolves
  // with the verdict. When unset, blocks pass through as normal errors.
  _safetyOverrideHandler: ((block: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>) | null = null;

  setSafetyOverrideHandler(fn: ((block: SafetyOverrideAskInfo) => Promise<SafetyOverrideVerdict>) | null): void {
    this._safetyOverrideHandler = fn;
  }

  // ask_user handler — set by the UI (app.tsx). Invoked when the model calls the
  // `ask_user` tool: the UI surfaces an agent-authored card and resolves with the
  // human's answer string, which becomes the tool result. When unset (headless
  // without an answerer), the tool returns the dismissed sentinel so the agent
  // still continues from its own judgment.
  _askUserHandler: ((info: AskUserAskInfo) => Promise<string>) | null = null;

  setAskUserHandler(fn: ((info: AskUserAskInfo) => Promise<string>) | null): void {
    this._askUserHandler = fn;
  }

  // Tool-approval handler — set by the UI. Invoked from INSIDE a must-confirm
  // tool's execute (safe mode: main's read_file/grep) and resolves "allow" or
  // "deny"; the turn waits and then continues with the real tool-result or a
  // denial result. Unset (headless) → "no-approver". The signal aborts when the
  // turn does, so the UI can withdraw a card nobody is waiting on any more. See
  // tool-approval.ts for why this replaced the SDK needsApproval + "[Payment
  // approved]" resume.
  _toolApprovalHandler: ((info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<"allow" | "deny">) | null = null;

  setToolApprovalHandler(
    fn: ((info: ToolApprovalAskInfo, signal?: AbortSignal) => Promise<"allow" | "deny">) | null,
  ): void {
    this._toolApprovalHandler = fn;
  }
}
