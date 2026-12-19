/**
 * commands/dispatch.ts — one job: route one typed command. Built-ins first (commands/builtins.ts), then
 * the slash registry: parse the name and raw arguments, dispatch with the TUI's slash context, and apply what
 * it returns (unknown-command toast, sentinels via commands/slash-result.ts, /ideal and /council via flows/,
 * otherwise the text itself). Returns whether the command was handled.
 */
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type BuiltinCommandCtx, runAgentCommand, runBuiltinCommand } from "./builtins.js";
import { applySlashResultSentinel, type SlashResultCtx } from "./slash-result.js";
import { type CouncilRunCtx, runCouncilFlow } from "../flows/council-run.js";
import { type IdealRunCtx, runIdealFlow } from "../flows/ideal-run.js";
import { PASS } from "../keys/pass.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import { dispatchSlash } from "../../slash/registry.js";
import { buildAssistantEntry } from "../../utils/format.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { ProviderId } from "../../../providers/types.js";
import { statusBarStore } from "../../../state/status-bar-store.js";
import type { ChatEntry } from "../../../types/index";
import { appendCrashLog } from "../../../utils/crash-log.js";
import { getCurrentModel } from "../../../utils/settings";

export interface DispatchCtx {
  agent: Agent;
  isProcessingRef: RefObject<boolean>;
  messages: ChatEntry[];
  model: string;
  pushToast: (level: ToastLevel, text: string) => void;
  refreshProvidersWithKey: () => Promise<void>;
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
  setIsProcessing: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setModel: Dispatch<SetStateAction<string>>;
  setModelPickerFocus: Dispatch<SetStateAction<"models" | "providers">>;
  setModelSearchQuery: Dispatch<SetStateAction<string>>;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
}

/** Every binding a command can reach: the dispatcher's own reads plus each handler's and flow's ctx. */
export type CommandCtx = DispatchCtx & BuiltinCommandCtx & SlashResultCtx & CouncilRunCtx & IdealRunCtx;

export function runCommand(cmd: string, ctx: CommandCtx): boolean {
  const {
    agent,
    isProcessingRef,
    messages,
    model,
    pushToast,
    refreshProvidersWithKey,
    setApiKeyPrompt,
    setIsProcessing,
    setMessages,
    setModel,
    setModelPickerFocus,
    setModelSearchQuery,
    setShowModelPicker,
  } = ctx;
  const c = cmd.trim().toLowerCase();
  const builtin = runBuiltinCommand(c, ctx);
  if (builtin !== PASS) return builtin;
  const agentCommand = runAgentCommand(cmd, c, ctx);
  if (agentCommand !== PASS) return agentCommand;
  // Plan 06: fallback to slash registry (dispatchSlash) for custom commands like /route
  if (c.startsWith("/")) {
    // Parse the ARGUMENTS off the raw input, not off `c`. `c` is
    // lowercased so `/Council` matches `/council` — but deriving args from
    // it lowercased every argument of every slash command too. Measured
    // live (session 770cc78e13cc): a `/council` brief citing
    // `/mnt/data/Personal/Core/shipd-challenges/...` reached the council as
    // `/mnt/data/personal/core/...`, which does not exist on a
    // case-sensitive filesystem — the debate ran with ZERO tool calls
    // because every read of the reference implementation missed. It also
    // flattened `RetryCallState` → `retrycallstate`. Only the command NAME
    // needs case folding.
    const rawBody = cmd.trim().slice(1);
    const split = rawBody.match(/^(\S+)(?:[^\S\n]*([\s\S]*))?$/);
    const name = (split?.[1] ?? "").toLowerCase();
    // `argsText` keeps the remainder verbatim (line breaks included);
    // `args` stays whitespace-split for handlers that match on tokens.
    const argsText = (split?.[2] ?? "").trim();
    const args = argsText.length > 0 ? argsText.split(/\s+/) : [];
    dispatchSlash(name, args, {
      cwd: agent.getCwd(),
      tenantId: "local",
      defaultProvider: agent.getProviderId(),
      defaultModel: model,
      lastPrompt: messages[messages.length - 1]?.content,
      sessionId: agent.getSessionId() ?? undefined,
      getLiveEntries: () => messages,
      argsText,
      getPermissionMode: () => agent.effectivePermissionMode,
      setPermissionMode: (mode) => agent.setPermissionModeFromUser(mode),
      // /provider add: reuse the picker's hidden key prompt (K) instead of a second secret input.
      openCustomProviderKeyPrompt: (draft) => {
        setModelSearchQuery("");
        setModelPickerFocus("providers");
        setShowModelPicker(true);
        setApiKeyPrompt({ provider: draft.name as ProviderId, value: "", error: null, customAdd: draft });
      },
      refreshProviders: () => refreshProvidersWithKey(),
      leaveRemovedProvider: (name) => {
        const from = agent.getModel();
        if (!from.startsWith(`${name}/`)) return undefined;
        // The pins are already cleared, so this resolves the next configured or catalog default.
        agent.setModel(getCurrentModel());
        setModel(agent.getModel());
        statusBarStore.setState({ model: agent.getModel(), provider: agent.getProviderId() });
        return { from, to: agent.getModel() };
      },
    })
      .then(async (result) => {
        if (result === null) {
          // No handler for this name. Returning quietly made a mistyped (or
          // never-wired) command indistinguishable from a working one that
          // prints nothing — which is exactly how /update looked dead.
          pushToast("error", `Unknown command: /${name}`);
          return;
        }

        if ((await applySlashResultSentinel(result, ctx)) !== PASS) return;

        if (result.startsWith("__PRODUCT_LOOP__") || result.includes("\n__PRODUCT_LOOP__\n")) {
          await runIdealFlow(result, ctx);
          return;
        }

        if (result.startsWith("__COUNCIL__")) {
          await runCouncilFlow(result, ctx);
          return;
        }

        setMessages((prev) => [...prev, buildAssistantEntry(result, { local: true })]);
      })
      .catch((err: unknown) => {
        // A slash handler that throws must never escape as an unhandled
        // rejection — that path (headless) calls process.exit(1) and (TUI) is
        // now suppressed by setTuiActive, so without this the user is either
        // kicked out or sees nothing (e.g. /export when buildChatEntries' DB
        // read throws). Surface it in-band, log to crash.log, release the
        // composer.
        const emsg = err instanceof Error ? err.message : String(err);
        appendCrashLog("SLASH", `/${name}: ${err instanceof Error ? err.stack || err.message : emsg}`);
        setMessages((prev) => [...prev, buildAssistantEntry(`/${name} failed: ${emsg}`)]);
      })
      .finally(() => {
        isProcessingRef.current = false;
        setIsProcessing(false);
      });
    return true;
  }

  return false;
}
