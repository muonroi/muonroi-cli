/**
 * commands/slash-menu-actions.ts — one job: run the action for the item picked in the slash-command
 * menu (close the menu, then open the matching picker/modal, start a session, run a command, or delegate a
 * typed slash command to handleCommand).
 */
import type { TextareaRenderable } from "@opentui/core";
import * as path from "node:path";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { LiveUpdate } from "../../live-state.js";
import { COMMIT_PR_PROMPT, COMMIT_PUSH_PROMPT, REVIEW_PROMPT } from "../../slash-builtins.js";
import { type SlashMenuItem, VISIBLE_SLASH_MENU_ITEMS } from "../../slash/menu-items.js";
import { dispatchSlash } from "../../slash/registry.js";
import { buildAssistantEntry } from "../../utils/format.js";
import { groupToolEntries } from "../../utils/group-tool-entries.js";
import { deliberateCompact } from "../../../flow/compaction/index.js";
import { type CompactProgress, stageProgress } from "../../../flow/compaction/progress.js";
import { createCompactionSummaryMessage } from "../../../orchestrator/compaction.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { appendCompaction, getNextMessageSequence, revertLatestCompaction } from "../../../storage/index.js";
import type { ChatEntry } from "../../../types/index";
import type { ResumeEntry } from "../../../types/index.js";
import { appendCrashLog } from "../../../utils/crash-log.js";
import { logger } from "../../../utils/logger.js";
import { buildVerifyPrompt } from "../../../verify/entrypoint";

export interface SlashMenuActionCtx {
  agent: Agent;
  handleCommand: (cmd: string) => boolean;
  handleExit: () => void;
  inputRef: RefObject<TextareaRenderable | null>;
  isProcessingRef: RefObject<boolean>;
  messages: ChatEntry[];
  model: string;
  openJobsModal: () => void;
  openMcpModal: () => void;
  openSandboxPicker: () => void;
  openWalletPicker: () => void;
  processMessage: (
    text: string,
    displayText?: string,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  resetToNewSession: () => void;
  runUpdateFromUi: () => void;
  setCompactRun: Dispatch<SetStateAction<{ progress: CompactProgress; startedAt: number } | null>>;
  setConnectModalIndex: Dispatch<SetStateAction<number>>;
  setIsProcessing: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setModelPickerIndex: Dispatch<SetStateAction<number>>;
  setModelSearchQuery: Dispatch<SetStateAction<string>>;
  setSessionPickerIndex: (update: LiveUpdate<number>) => void;
  setSessionPickerList: Dispatch<SetStateAction<ResumeEntry[]>>;
  setShowConnectModal: Dispatch<SetStateAction<boolean>>;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
  setShowSessionPicker: Dispatch<SetStateAction<boolean>>;
  setShowSlashMenuSync: (v: boolean | ((prev: boolean) => boolean)) => void;
}

export function runSlashMenuAction(item: SlashMenuItem, ctx: SlashMenuActionCtx): true | undefined {
  const {
    agent,
    handleCommand,
    handleExit,
    inputRef,
    isProcessingRef,
    messages,
    model,
    openJobsModal,
    openMcpModal,
    openSandboxPicker,
    openWalletPicker,
    processMessage,
    resetToNewSession,
    runUpdateFromUi,
    setCompactRun,
    setConnectModalIndex,
    setIsProcessing,
    setMessages,
    setModelPickerIndex,
    setModelSearchQuery,
    setSessionPickerIndex,
    setSessionPickerList,
    setShowConnectModal,
    setShowModelPicker,
    setShowSessionPicker,
    setShowSlashMenuSync,
  } = ctx;
  setShowSlashMenuSync(false);
  inputRef.current?.clear();
  switch (item.id) {
    case "new":
      resetToNewSession();
      break;
    case "providers":
    case "models":
      setShowModelPicker(true);
      setModelPickerIndex(0);
      setModelSearchQuery("");
      break;
    case "sandbox":
      openSandboxPicker();
      break;
    case "wallet":
      openWalletPicker();
      break;
    case "remote-control":
      setConnectModalIndex(0);
      setShowConnectModal(true);
      break;
    case "exit":
      handleExit();
      break;
    case "help":
      setMessages((p) => [
        ...p,
        {
          type: "assistant",
          content: VISIBLE_SLASH_MENU_ITEMS.map((i) => `/${i.label} — ${i.description}`).join("\n"),
          local: true,
          timestamp: new Date(),
        },
      ]);
      break;
    case "jobs":
      openJobsModal();
      break;
    case "mcp":
      openMcpModal();
      break;
    case "review":
      processMessage(REVIEW_PROMPT);
      break;
    case "verify":
      processMessage(buildVerifyPrompt(agent.getCwd()));
      break;
    case "commit-push":
      processMessage(COMMIT_PUSH_PROMPT);
      break;
    case "commit-pr":
      processMessage(COMMIT_PR_PROMPT);
      break;
    case "council":
      inputRef.current?.clear();
      inputRef.current?.insertText("/council ");
      try {
        (inputRef.current as unknown as { focus?: () => void })?.focus?.();
      } catch {
        /* opentui versions vary */
      }
      break;
    case "update":
      runUpdateFromUi();
      break;
    case "skill-create":
      handleCommand("/skill-create");
      break;
    case "skill":
      inputRef.current?.clear();
      inputRef.current?.insertText("/skill ");
      break;
    case "clear":
      agent.clearHistory();
      resetToNewSession();
      break;
    case "resume": {
      // Open the picker (delegates to the same path as typing `/resume`)
      // so the user can pick a session and resume it directly instead of
      // having to remember the id + relaunch by hand.
      try {
        const { SessionStore } =
          require("../../../storage/sessions.js") as typeof import("../../../storage/sessions.js");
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
      break;
    }
    default: {
      // `council` is routed through handleCommand — the SAME path a typed
      // `/council` takes — instead of being handled again below. Two
      // `__COUNCIL__` handlers used to exist in this file with DIFFERENT
      // behaviour: the typed one drives `agent.runCouncilV2` (launch card,
      // intent lock, debate UI wiring, post-debate/post-plan cards), while
      // the one in this branch called the legacy `agent.runCouncilRound`
      // generator (since deleted from orchestrator.ts), which never reached `runCouncil`
      // at all — so picking "council" from the menu silently ran a different,
      // gate-less council. It also parsed the topic wrong: the sentinel is
      // `__COUNCIL__\n<rounds>\n<topic>` (src/ui/slash/council.ts:48) and
      // that branch stripped only the first line, leaking the rounds line
      // into the topic. Reachable in practice: with no args the handler falls
      // back to `ctx.lastPrompt`, so it does return the sentinel.
      if (item.id === "council") {
        handleCommand("/council");
        break;
      }
      // Dispatch to slash registry for registered commands (compact, cost, ee, route, plan, execute, discuss, expand, optimize, debug)
      dispatchSlash(item.id, [], {
        cwd: agent.getCwd(),
        getPermissionMode: () => agent.effectivePermissionMode,
        setPermissionMode: (mode) => agent.setPermissionModeFromUser(mode),
        tenantId: "local",
        defaultProvider: agent.getProviderId(),
        defaultModel: model,
        lastPrompt: messages[messages.length - 1]?.content,
        sessionId: agent.getSessionId() ?? undefined,
        getLiveEntries: () => messages,
      })
        .then(async (result) => {
          if (result === null) return;
          if (result.startsWith("__COMPACT__")) {
            const match = result.match(/Instructions:\s*(.+)/);
            const instructions = match ? match[1].trim() : "";
            const flowDir = path.join(agent.getCwd(), ".muonroi-flow");
            const startedAt = Date.now();
            setCompactRun({ progress: stageProgress("artifacts"), startedAt });
            try {
              const cr = await deliberateCompact(flowDir, agent.getMessages(), "", 4096, model, instructions, (p) =>
                setCompactRun((prev) => (prev ? { ...prev, progress: p } : prev)),
              );
              const sessionId = agent.getSessionId();
              if (sessionId) {
                const nextSeq = getNextMessageSequence(sessionId);
                appendCompaction(sessionId, nextSeq, cr.summary, cr.tokensBeforeCompress);
              }
              const summaryMsg = createCompactionSummaryMessage(cr.summary);
              agent.setMessages([summaryMsg]);
              await agent.carryDelegationLedgerAfterCompaction();
              setMessages(groupToolEntries(agent.getChatEntries()));
              setMessages((prev) => [
                ...prev,
                buildAssistantEntry(
                  `Compaction: ${cr.decisionsExtracted} decisions extracted, ${cr.tokensBeforeCompress} → ${cr.tokensAfterCompress} tokens.\nSnapshot: ${cr.historyPath}`,
                ),
              ]);
            } catch (e: unknown) {
              setMessages((prev) => [...prev, buildAssistantEntry(`Compaction failed: ${e}`)]);
            } finally {
              setCompactRun(null);
            }
            return;
          }
          if (result.startsWith("__EXPAND__") || result.startsWith("__EXPAND_JSON__")) {
            const sessionId = agent.getSessionId();
            if (result.startsWith("__EXPAND_JSON__")) {
              try {
                const lines = result.split("\n");
                const jsonStr = lines[1]!;
                const restoredMessages = JSON.parse(jsonStr);
                if (sessionId) {
                  revertLatestCompaction(sessionId);
                }
                agent.setMessages(restoredMessages);
                // The restored pre-compaction history may carry a stale ledger snapshot; replace it
                // with the live registry state (same contract as /compact).
                await agent.carryDelegationLedgerAfterCompaction();
                setMessages(groupToolEntries(agent.getChatEntries()));
                const text = lines.slice(2).join("\n");
                setMessages((prev) => [...prev, buildAssistantEntry(text)]);
                return;
              } catch (e) {
                // Fall through to the plain-text restore below.
                logger.warn("ui", "[/expand] JSON history restore failed; showing plain-text context", {
                  sessionId,
                  error: e instanceof Error ? e.message : String(e),
                });
              }
            }
            const content = result.replace(/^__EXPAND__\n[^\n]*\n?/, "");
            setMessages((prev) => [...prev, buildAssistantEntry(`Restored session context:\n${content}`)]);
            return;
          }
          if (result.startsWith("__CLEAR__")) {
            const summary = result.replace(/^__CLEAR__\n/, "");
            agent.clearHistory();
            setMessages([buildAssistantEntry(`Session cleared and relocked.\n\n${summary}`)]);
            return;
          }
          if (result === "__PIN_LAST__") {
            const seq = agent.pinLastUserMessage();
            setMessages((prev) => [
              ...prev,
              buildAssistantEntry(
                seq === null
                  ? "No user message to pin."
                  : `Pinned user message (seq=${seq}). It will survive compaction.`,
                { local: true },
              ),
            ]);
            return;
          }
          if (result.startsWith("__PIN_SEQ__")) {
            const seq = Number.parseInt(result.split("\n")[1] ?? "", 10);
            const ok = Number.isFinite(seq) && agent.pinMessageBySeq(seq);
            setMessages((prev) => [
              ...prev,
              buildAssistantEntry(
                ok ? `Pinned message seq=${seq}.` : `Could not pin seq=${seq} (not found or not a user message).`,
                { local: true },
              ),
            ]);
            return;
          }
          if (result.startsWith("__UNPIN_SEQ__")) {
            const seq = Number.parseInt(result.split("\n")[1] ?? "", 10);
            const ok = Number.isFinite(seq) && agent.unpinMessageBySeq(seq);
            setMessages((prev) => [
              ...prev,
              buildAssistantEntry(ok ? `Unpinned seq=${seq}.` : `seq=${seq} was not pinned.`, { local: true }),
            ]);
            return;
          }
          if (result === "__PINS_LIST__") {
            const seqs = agent.getPinnedSeqs();
            setMessages((prev) => [
              ...prev,
              buildAssistantEntry(seqs.length === 0 ? "No pinned messages." : `Pinned seqs: ${seqs.join(", ")}`, {
                local: true,
              }),
            ]);
            return;
          }
          // No `__COUNCIL__` branch here — `council` is intercepted above and
          // routed through handleCommand so both entry points share ONE
          // implementation. See that comment for what the removed branch did
          // differently (legacy runCouncilRound — since removed — wrong topic parse).
          setMessages((prev) => [...prev, buildAssistantEntry(result, { local: true })]);
        })
        .catch((err: unknown) => {
          // See the typed-slash .catch above: a throwing slash handler must
          // surface in-band, never become a fatal unhandledRejection.
          const emsg = err instanceof Error ? err.message : String(err);
          appendCrashLog("SLASH", `/${item.id}: ${err instanceof Error ? err.stack || err.message : emsg}`);
          setMessages((prev) => [...prev, buildAssistantEntry(`/${item.id} failed: ${emsg}`)]);
        })
        .finally(() => {
          isProcessingRef.current = false;
          setIsProcessing(false);
        });
      return true;
    }
  }
}
