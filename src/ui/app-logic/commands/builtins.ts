/**
 * commands/builtins.ts — one job: run the built-in slash commands that never reach the slash registry.
 * runBuiltinCommand: commands that open a picker/modal, start a new session, quit, update, or send a fixed
 * prompt (/review, /verify, /commit-*). runAgentCommand: /ee-context, /btw side questions, custom
 * subagent commands, /skill-create and skill invocations. Each returns true when it handled the command
 * and PASS when the command is not its own; checked in this order, first match wins.
 */
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "../keys/pass.js";
import type { BtwState } from "../../components/btw-overlay.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { LiveUpdate } from "../../live-state.js";
import {
  buildCustomSubagentSlashPrompt,
  COMMIT_PR_PROMPT,
  COMMIT_PUSH_PROMPT,
  parseCustomSubagentSlashCommand,
  REVIEW_PROMPT,
} from "../../slash-builtins.js";
import { SLASH_MENU_ITEMS } from "../../slash/menu-items.js";
import { listSlashCommands } from "../../slash/registry.js";
import type { QueuedMessage } from "../../types.js";
import { buildAssistantEntry, buildUserEntry } from "../../utils/format.js";
import { ASK_USER_DISMISSED, type AskUserAskInfo } from "../../../orchestrator/ask-user.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { ChatEntry, CouncilQuestionData, ResumeEntry } from "../../../types/index";
import { logger } from "../../../utils/logger.js";
import { type CustomSubagentConfig, loadUserSettings, saveUserSettings } from "../../../utils/settings";
import { runSkillCreateFlow } from "../../../utils/skill-authoring.js";
import { resolveSkillSlashCommand } from "../../../utils/skill-invocation.js";
import { buildVerifyPrompt } from "../../../verify/entrypoint";

export interface BuiltinCommandCtx {
  agent: Agent;
  btwAbortRef: RefObject<AbortController | null>;
  btwStateRef: RefObject<BtwState | null>;
  handleExit: () => void;
  isProcessingRef: RefObject<boolean>;
  openAgentsModal: () => void;
  openAskUserCard: (info: AskUserAskInfo) => Promise<string>;
  openJobsModal: () => void;
  openMcpModal: () => void;
  openSandboxPicker: () => void;
  openScheduleModal: () => void;
  openWalletPicker: () => void;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  processMessage: (
    text: string,
    displayText?: string,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  resetToNewSession: () => void;
  runUpdateFromUi: () => void;
  setBtwState: Dispatch<SetStateAction<BtwState | null>>;
  setConnectModalIndex: Dispatch<SetStateAction<number>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setModelPickerIndex: Dispatch<SetStateAction<number>>;
  setModelSearchQuery: Dispatch<SetStateAction<string>>;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setSessionPickerIndex: (update: LiveUpdate<number>) => void;
  setSessionPickerList: Dispatch<SetStateAction<ResumeEntry[]>>;
  setShowConnectModal: Dispatch<SetStateAction<boolean>>;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
  setShowSessionPicker: Dispatch<SetStateAction<boolean>>;
  subAgents: CustomSubagentConfig[];
}

export function runBuiltinCommand(c: string, ctx: BuiltinCommandCtx): true | typeof PASS {
  const {
    agent,
    handleExit,
    openAgentsModal,
    openJobsModal,
    openMcpModal,
    openSandboxPicker,
    openScheduleModal,
    openWalletPicker,
    processMessage,
    resetToNewSession,
    runUpdateFromUi,
    setConnectModalIndex,
    setMessages,
    setModelPickerIndex,
    setModelSearchQuery,
    setSessionPickerIndex,
    setSessionPickerList,
    setShowConnectModal,
    setShowModelPicker,
    setShowSessionPicker,
  } = ctx;
  if (c === "/clear") {
    resetToNewSession();
    return true;
  }
  if (c === "/providers" || c === "/model" || c === "/models") {
    setShowModelPicker(true);
    setModelPickerIndex(0);
    setModelSearchQuery("");
    return true;
  }
  if (c === "/sandbox") {
    openSandboxPicker();
    return true;
  }
  if (c === "/sessions" || c === "/session" || c === "/resume") {
    try {
      const { SessionStore } = require("../../../storage/sessions.js") as typeof import("../../../storage/sessions.js");
      const list = new SessionStore(agent.getCwd()).listRecentSessions(20);
      setSessionPickerList(list);
      setSessionPickerIndex(0);
      setShowSessionPicker(true);
    } catch (err) {
      console.error(`[session-picker] list failed: ${(err as Error)?.message ?? err}`);
      setMessages((p) => [
        ...p,
        {
          type: "assistant",
          content: `Failed to list sessions: ${err instanceof Error ? err.message : String(err)}`,
          timestamp: new Date(),
        },
      ]);
    }
    return true;
  }
  if (c === "/wallet") {
    openWalletPicker();
    return true;
  }
  if (c === "/remote-control") {
    setConnectModalIndex(0);
    setShowConnectModal(true);
    return true;
  }
  if (c === "/mcp" || c === "/mcps") {
    openMcpModal();
    return true;
  }
  if (c === "/agents" || c === "/agent") {
    openAgentsModal();
    return true;
  }
  if (c === "/jobs" || c === "/bg") {
    openJobsModal();
    return true;
  }
  if (c === "/schedule" || c === "/schedules") {
    openScheduleModal();
    return true;
  }
  if (c === "/quit" || c === "/exit" || c === "/q") {
    handleExit();
    return true;
  }
  // /update existed only as a slash-MENU entry and as the update modal's
  // Enter key. Typing it fell through to dispatchSlash, which has no
  // "update" handler, returns null, and the caller returns on null — so the
  // command did nothing at all, silently.
  if (c === "/update") {
    runUpdateFromUi();
    return true;
  }
  if (c === "/review") {
    processMessage(REVIEW_PROMPT);
    return true;
  }
  if (c === "/verify") {
    processMessage(buildVerifyPrompt(agent.getCwd()));
    return true;
  }
  if (c === "/commit-push") {
    processMessage(COMMIT_PUSH_PROMPT);
    return true;
  }
  if (c === "/commit-pr") {
    processMessage(COMMIT_PR_PROMPT);
    return true;
  }
  return PASS;
}

export function runAgentCommand(cmd: string, c: string, ctx: BuiltinCommandCtx): true | typeof PASS {
  const {
    agent,
    btwAbortRef,
    btwStateRef,
    isProcessingRef,
    openAskUserCard,
    pendingCouncilQuestionRef,
    processMessage,
    pushToast,
    queuedMessagesRef,
    setBtwState,
    setMessages,
    setQueuedMessages,
    subAgents,
  } = ctx;
  // Phase 21 / Plan 02 / T3: BB-context feature flag toggle.
  // `/ee-context on|off|status` — surfaces userSettings.eeBBContext.
  if (c === "/ee-context" || c.startsWith("/ee-context ")) {
    const arg = c.slice("/ee-context".length).trim();
    const current = loadUserSettings().eeBBContext !== false; // default ON
    if (arg === "" || arg === "status") {
      pushToast("info", `BB context: ${current ? "ON" : "OFF"}`);
      return true;
    }
    if (arg === "on") {
      saveUserSettings({ eeBBContext: true });
      pushToast("info", "BB context: ON");
      return true;
    }
    if (arg === "off") {
      saveUserSettings({ eeBBContext: false });
      pushToast("info", "BB context: OFF");
      return true;
    }
    pushToast("warn", "Usage: /ee-context on|off|status");
    return true;
  }
  if (c.startsWith("/btw ") || c === "/btw") {
    const question = cmd.trim().slice(4).trim();
    if (!question) {
      setMessages((prev) => [
        ...prev,
        buildAssistantEntry("Usage: /btw <question>\nExample: /btw what does useEffect cleanup do?"),
      ]);
      return true;
    }
    const ac = new AbortController();
    btwAbortRef.current = ac;
    const loadingState: BtwState = { status: "loading", question };
    btwStateRef.current = loadingState;
    setBtwState(loadingState);
    agent
      .askSideQuestion(question, ac.signal)
      .then((result) => {
        if (ac.signal.aborted) return;
        const doneState: BtwState = { status: "done", question, answer: result.response };
        btwStateRef.current = doneState;
        setBtwState(doneState);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        const errState: BtwState = {
          status: "error",
          question,
          error: err instanceof Error ? err.message : String(err),
        };
        btwStateRef.current = errState;
        setBtwState(errState);
      });
    return true;
  }
  const customSubagentCommand = parseCustomSubagentSlashCommand(cmd, subAgents);
  if (customSubagentCommand) {
    if (!customSubagentCommand.prompt) {
      setMessages((prev) => [
        ...prev,
        buildAssistantEntry(
          `Usage: /${customSubagentCommand.agentName} <task>\nExample: /${customSubagentCommand.agentName} review the latest changes`,
        ),
      ]);
      return true;
    }

    processMessage(buildCustomSubagentSlashPrompt(customSubagentCommand.agentName, customSubagentCommand.prompt));
    return true;
  }
  // /skill-create [name] [--project|--user] [description]: asks (askcard)
  // only for what was not typed, then writes the SKILL.md scaffold.
  if (c === "/skill-create" || c.startsWith("/skill-create ")) {
    if (pendingCouncilQuestionRef.current) {
      pushToast("warn", "Answer the open question first, then run /skill-create again.");
      return true;
    }
    const argsText = cmd.trim().slice("/skill-create".length);
    // Also makes the transcript (where askcards render) mount on a fresh session.
    setMessages((prev) => [
      ...prev,
      buildUserEntry(cmd.trim()),
      buildAssistantEntry("Creating an Agent Skill — answer the questions below (Esc cancels)."),
    ]);
    runSkillCreateFlow({
      cwd: agent.getCwd(),
      argsText,
      ask: async (q) => {
        const answer = await openAskUserCard({
          question: q.question,
          context: q.context,
          options: q.options,
          defaultIndex: q.defaultIndex,
        });
        return answer === ASK_USER_DISMISSED ? null : answer;
      },
    })
      .then((result) => {
        setMessages((prev) => [...prev, buildAssistantEntry(result.message)]);
        if (result.ok) pushToast("info", "Skill created");
      })
      .catch((err: unknown) => {
        const emsg = err instanceof Error ? err.message : String(err);
        logger.warn("ui", "[/skill-create] flow failed", { error: emsg });
        setMessages((prev) => [...prev, buildAssistantEntry(`/skill-create failed: ${emsg}`)]);
      });
    return true;
  }
  // /skill <name> [args] and /<skill-name> [args]: the rendered SKILL.md
  // body becomes this turn's message. Commands that already own a name win.
  const skillInvocation = resolveSkillSlashCommand(cmd, agent.getCwd(), (name) => {
    return listSlashCommands().includes(name) || SLASH_MENU_ITEMS.some((item) => item.id === name);
  });
  if (skillInvocation) {
    if (skillInvocation.kind === "error") {
      setMessages((prev) => [...prev, buildAssistantEntry(skillInvocation.text)]);
      return true;
    }
    if (isProcessingRef.current) {
      queuedMessagesRef.current.push({ text: skillInvocation.message, displayText: skillInvocation.display });
      setQueuedMessages(queuedMessagesRef.current.map((msg) => msg.displayText));
      return true;
    }
    processMessage(skillInvocation.message, skillInvocation.display);
    return true;
  }
  return PASS;
}
