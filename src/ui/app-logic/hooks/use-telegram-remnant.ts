/**
 * hooks/use-telegram-remnant.ts — one job: hold the removed Telegram feature's hook remnant, UNCHANGED:
 * its state/refs (bridge handle, per-user agents, token/pair/connect modals), the bridge UI callbacks and
 * start effect, and the bridge stop effect + connect-modal actions. createTelegramBridge is a null stub
 * (app-logic/telegram-remnant.ts), so the start path still calls .start() on null exactly as before;
 * deleting this remnant is a separate behaviour-change follow-up. Three hooks because other UAL hooks sit
 * between the runs; each is a contiguous run called at its original spot, and params keep their
 * original names so every deps array reads as before.
 */
import type { AppStartupConfig } from "../../types.js";
import { Agent } from "../../../orchestrator/orchestrator";
import {
  type TelegramBridgeHandle,
  createTelegramBridge,
  getTelegramSourceLabel,
  approvePairingCode,
  type createTurnCoordinator,
} from "../telegram-remnant.js";
import type { TextareaRenderable } from "@opentui/core";
import { useRef, useState, type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect } from "react";
import type { ChatEntry, SubagentStatus, ToolCall, ToolResult } from "../../../types/index";
import {
  getTelegramBotToken,
  loadUserSettings,
  type SandboxMode,
  type SandboxSettings,
  saveUserSettings,
  saveApprovedTelegramUserId,
} from "../../../utils/settings";
import type { ActiveTurnState } from "../../types.js";
import { buildUserEntry } from "../../utils/format.js";

export function useTelegramRemnantState() {
  const bridgeRef = useRef<TelegramBridgeHandle | null>(null);
  const telegramAgentsRef = useRef<Map<number, Agent>>(new Map());
  const telegramEntryCountsRef = useRef<Map<number, number>>(new Map());
  const telegramSubagentUnsubsRef = useRef<Map<number, () => void>>(new Map());
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [showTelegramTokenModal, setShowTelegramTokenModal] = useState(false);
  const [showTelegramPairModal, setShowTelegramPairModal] = useState(false);
  const [telegramTokenError, setTelegramTokenError] = useState<string | null>(null);
  const [telegramPairError, setTelegramPairError] = useState<string | null>(null);
  const [connectModalIndex, setConnectModalIndex] = useState(0);
  const telegramTokenInputRef = useRef<TextareaRenderable>(null);
  const telegramPairInputRef = useRef<TextareaRenderable>(null);
  const showConnectModalRef = useRef(false);
  const showTelegramTokenModalRef = useRef(false);
  const showTelegramPairModalRef = useRef(false);
  return {
    telegramAgentsRef,
    telegramEntryCountsRef,
    telegramSubagentUnsubsRef,
    bridgeRef,
    showConnectModalRef,
    showConnectModal,
    showTelegramTokenModalRef,
    showTelegramTokenModal,
    showTelegramPairModalRef,
    showTelegramPairModal,
    telegramTokenInputRef,
    setTelegramTokenError,
    setShowTelegramTokenModal,
    setShowTelegramPairModal,
    setTelegramPairError,
    telegramPairInputRef,
    setShowConnectModal,
    setConnectModalIndex,
    connectModalIndex,
    telegramPairError,
    telegramTokenError,
  };
}

export interface TelegramBridgeUiParams {
  activeTurnRef: RefObject<ActiveTurnState | null>;
  appendLiveToolResult: (toolCall: ToolCall, toolResult: ToolResult) => void;
  applyTelegramAssistantPreview: (fullContent: string) => void;
  beginLiveTurn: (turn: Omit<ActiveTurnState, "latestAssistantText" | "flushedAssistantChars">) => void;
  bridgeRef: RefObject<TelegramBridgeHandle | null>;
  coordinatorRef: RefObject<ReturnType<typeof createTurnCoordinator>>;
  finalizeActiveTurn: ({ wasInterrupted, hadError }?: { wasInterrupted?: boolean; hadError?: boolean }) => void;
  hasApiKey: boolean;
  hasApiKeyRef: RefObject<boolean>;
  sandboxMode: SandboxMode;
  sandboxSettings: SandboxSettings;
  scrollToBottom: () => void;
  setActiveSubagent: Dispatch<SetStateAction<SubagentStatus | null>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  showLiveToolCalls: (toolCalls: ToolCall[]) => void;
  startupConfig: AppStartupConfig;
  telegramAgentsRef: RefObject<Map<number, Agent>>;
  telegramEntryCountsRef: RefObject<Map<number, number>>;
  telegramSubagentUnsubsRef: RefObject<Map<number, () => void>>;
}

export function useTelegramBridgeUi(params: TelegramBridgeUiParams) {
  const {
    activeTurnRef,
    appendLiveToolResult,
    applyTelegramAssistantPreview,
    beginLiveTurn,
    bridgeRef,
    coordinatorRef,
    finalizeActiveTurn,
    hasApiKey,
    hasApiKeyRef,
    sandboxMode,
    sandboxSettings,
    scrollToBottom,
    setActiveSubagent,
    setMessages,
    showLiveToolCalls,
    startupConfig,
    telegramAgentsRef,
    telegramEntryCountsRef,
    telegramSubagentUnsubsRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef, telegramEntryCountsRef, telegramSubagentUnsubsRef, setActiveSubagent are stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const wireTelegramAgentUi = useCallback((userId: number, telegramAgent: Agent) => {
    if (!telegramEntryCountsRef.current.has(userId)) {
      telegramEntryCountsRef.current.set(userId, telegramAgent.getChatEntries().length);
    }

    if (telegramSubagentUnsubsRef.current.has(userId)) {
      return;
    }

    const unsubscribe = telegramAgent.onSubagentStatus((status) => {
      if (activeTurnRef.current?.agent !== telegramAgent) return;
      setActiveSubagent(status);
    });
    telegramSubagentUnsubsRef.current.set(userId, unsubscribe);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: hasApiKeyRef, telegramAgentsRef are stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const getTelegramAgent = useCallback(
    (userId: number) => {
      const map = telegramAgentsRef.current;
      const existing = map.get(userId);
      if (existing) {
        wireTelegramAgentUi(userId, existing);
        return existing;
      }

      // F0: the key src/index.ts already resolved under the subscription-first
      // policy (the "oauth" sentinel when a subscription login exists). Never
      // re-read the ambient MUONROI_API_KEY here — it would become the Telegram
      // Agent's silent subscription-fallback backup.
      // Same gate as the Telegram bridge: when no key was resolved at startup but
      // one was added since (hasApiKeyRef), the "oauth" sentinel lets the Agent's
      // own auth init resolve it from the policy store.
      const apiKey: string | undefined = startupConfig.apiKey || (hasApiKeyRef.current ? "oauth" : undefined);
      if (!apiKey) {
        throw new Error("API key required. Set MUONROI_API_KEY or add via CLI.");
      }

      const u = loadUserSettings();
      const sid = u.telegram?.sessionsByUserId?.[String(userId)];
      const a = new Agent(apiKey, startupConfig.baseURL, startupConfig.model, startupConfig.maxToolRounds, {
        session: sid,
        sandboxMode,
        sandboxSettings,
      });
      if (!sid && a.getSessionId()) {
        saveUserSettings({
          telegram: {
            ...u.telegram,
            sessionsByUserId: {
              ...u.telegram?.sessionsByUserId,
              [String(userId)]: a.getSessionId()!,
            },
          },
        });
      }
      wireTelegramAgentUi(userId, a);
      map.set(userId, a);
      return a;
    },
    [sandboxMode, sandboxSettings, startupConfig, wireTelegramAgentUi],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setMessages is a stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const appendTelegramUserMessage = useCallback(
    (event: { turnKey: string; userId: number; content: string }) => {
      const telegramAgent = getTelegramAgent(event.userId);
      beginLiveTurn({
        kind: "telegram",
        agent: telegramAgent,
        remoteKey: event.turnKey,
        userId: event.userId,
        sourceLabel: getTelegramSourceLabel("assistant", event.userId),
      });
      setMessages((prev) => [
        ...prev,
        buildUserEntry(event.content, {
          remoteKey: event.turnKey,
          sourceLabel: getTelegramSourceLabel("user", event.userId),
        }),
      ]);
      setTimeout(scrollToBottom, 10);
    },
    [beginLiveTurn, getTelegramAgent, scrollToBottom],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef is a stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const upsertTelegramAssistantMessage = useCallback(
    (event: { turnKey: string; userId: number; content: string; done: boolean }) => {
      if (activeTurnRef.current?.remoteKey !== event.turnKey) {
        const telegramAgent = getTelegramAgent(event.userId);
        beginLiveTurn({
          kind: "telegram",
          agent: telegramAgent,
          remoteKey: event.turnKey,
          userId: event.userId,
          sourceLabel: getTelegramSourceLabel("assistant", event.userId),
        });
      }

      applyTelegramAssistantPreview(event.content);
      if (event.done) {
        finalizeActiveTurn();
      }
    },
    [applyTelegramAssistantPreview, beginLiveTurn, finalizeActiveTurn, getTelegramAgent],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef is a stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const showTelegramToolCalls = useCallback(
    (event: { turnKey: string; userId: number; toolCalls: ToolCall[] }) => {
      if (activeTurnRef.current?.remoteKey !== event.turnKey) {
        const telegramAgent = getTelegramAgent(event.userId);
        beginLiveTurn({
          kind: "telegram",
          agent: telegramAgent,
          remoteKey: event.turnKey,
          userId: event.userId,
          sourceLabel: getTelegramSourceLabel("assistant", event.userId),
        });
      }
      showLiveToolCalls(event.toolCalls);
    },
    [beginLiveTurn, getTelegramAgent, showLiveToolCalls],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTurnRef is a stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const appendTelegramToolResult = useCallback(
    (event: { turnKey: string; userId: number; toolCall: ToolCall; toolResult: ToolResult }) => {
      if (activeTurnRef.current?.remoteKey !== event.turnKey) {
        const telegramAgent = getTelegramAgent(event.userId);
        beginLiveTurn({
          kind: "telegram",
          agent: telegramAgent,
          remoteKey: event.turnKey,
          userId: event.userId,
          sourceLabel: getTelegramSourceLabel("assistant", event.userId),
        });
      }
      appendLiveToolResult(event.toolCall, event.toolResult);
    },
    [appendLiveToolResult, beginLiveTurn, getTelegramAgent],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: bridgeRef, coordinatorRef, setMessages, hasApiKeyRef are stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const startTelegramBridge = useCallback(() => {
    const token = getTelegramBotToken();
    if (!token || !hasApiKeyRef.current) return;
    if (bridgeRef.current) return;

    const bridge = createTelegramBridge({
      token,
      getApprovedUserIds: () => loadUserSettings().telegram?.approvedUserIds ?? [],
      coordinator: coordinatorRef.current,
      getTelegramAgent,
      onUserMessage: appendTelegramUserMessage,
      onAssistantMessage: upsertTelegramAssistantMessage,
      onToolCalls: showTelegramToolCalls,
      onToolResult: appendTelegramToolResult,
      onError: (msg: string) => {
        setMessages((p) => [...p, { type: "assistant", content: `Telegram: ${msg}`, timestamp: new Date() }]);
      },
    });
    bridgeRef.current = bridge;
    bridge.start();
  }, [
    appendTelegramToolResult,
    appendTelegramUserMessage,
    getTelegramAgent,
    showTelegramToolCalls,
    upsertTelegramAssistantMessage,
  ]);

  /** Start long polling when a bot token is already saved (pairing UI is optional if already approved). */
  useEffect(() => {
    if (!hasApiKey) return;
    if (!getTelegramBotToken()) return;
    startTelegramBridge();
  }, [hasApiKey, startTelegramBridge]);
  return { startTelegramBridge };
}

export interface TelegramConnectActionsParams {
  bridgeRef: RefObject<TelegramBridgeHandle | null>;
  hasApiKeyRef: RefObject<boolean>;
  openApiKeyModal: () => void;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setShowConnectModal: Dispatch<SetStateAction<boolean>>;
  setShowTelegramPairModal: Dispatch<SetStateAction<boolean>>;
  setShowTelegramTokenModal: Dispatch<SetStateAction<boolean>>;
  setTelegramPairError: Dispatch<SetStateAction<string | null>>;
  setTelegramTokenError: Dispatch<SetStateAction<string | null>>;
  startTelegramBridge: () => void;
  telegramPairInputRef: RefObject<TextareaRenderable | null>;
  telegramTokenInputRef: RefObject<TextareaRenderable | null>;
}

export function useTelegramConnectActions(params: TelegramConnectActionsParams) {
  const {
    bridgeRef,
    hasApiKeyRef,
    openApiKeyModal,
    setMessages,
    setShowConnectModal,
    setShowTelegramPairModal,
    setShowTelegramTokenModal,
    setTelegramPairError,
    setTelegramTokenError,
    startTelegramBridge,
    telegramPairInputRef,
    telegramTokenInputRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: bridgeRef is a stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    return () => {
      void bridgeRef.current?.stop();
      bridgeRef.current = null;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: hasApiKeyRef, setShowTelegramPairModal, telegramTokenInputRef, setTelegramTokenError, setTelegramPairError, setMessages, setShowTelegramTokenModal are stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const submitTelegramToken = useCallback(() => {
    const token = (telegramTokenInputRef.current?.plainText || "").trim();
    if (!token) {
      setTelegramTokenError("Paste your bot token from @BotFather.");
      return;
    }
    if (!hasApiKeyRef.current) {
      setTelegramTokenError("Add an API key first.");
      return;
    }
    const u = loadUserSettings();
    saveUserSettings({ telegram: { ...u.telegram, botToken: token } });
    telegramTokenInputRef.current?.clear();
    setShowTelegramTokenModal(false);
    setTelegramTokenError(null);
    startTelegramBridge();
    setShowTelegramPairModal(true);
    setTelegramPairError(null);
    setMessages((p) => [
      ...p,
      {
        type: "assistant",
        content:
          "Telegram polling started. In Telegram, DM your bot and send /pair. Copy the code, then enter it below.",
        timestamp: new Date(),
      },
    ]);
  }, [startTelegramBridge]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: bridgeRef, setShowTelegramPairModal, telegramPairInputRef, setMessages, setTelegramPairError are stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const submitTelegramPair = useCallback(async () => {
    const code = (telegramPairInputRef.current?.plainText || "").trim();
    if (!code) {
      setTelegramPairError("Enter the pairing code.");
      return;
    }
    const result = approvePairingCode(code);
    if (!result.ok) {
      setTelegramPairError(result.error);
      return;
    }
    saveApprovedTelegramUserId(result.userId);
    telegramPairInputRef.current?.clear();
    setShowTelegramPairModal(false);
    setTelegramPairError(null);
    setMessages((p) => [
      ...p,
      {
        type: "assistant",
        content: `Telegram user ${result.userId} paired. Keep this CLI open while you use the bot.`,
        timestamp: new Date(),
      },
    ]);
    try {
      await bridgeRef.current?.sendDm(result.userId, "Pairing approved. You can message muonroi-cli here.");
    } catch {
      /* optional DM */
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: hasApiKeyRef, setShowConnectModal, setTelegramPairError, setTelegramTokenError, setShowTelegramTokenModal, setMessages, setShowTelegramPairModal are stable setter/ref/callback from useAppLogic / useTelegramRemnantState (passed as params); deps kept byte-identical (hook-contract test)
  const beginTelegramFromConnect = useCallback(() => {
    setShowConnectModal(false);
    if (!hasApiKeyRef.current) {
      setMessages((p) => [...p, { type: "assistant", content: "Add an API key first.", timestamp: new Date() }]);
      openApiKeyModal();
      return;
    }
    if (!getTelegramBotToken()) {
      setShowTelegramTokenModal(true);
      setTelegramTokenError(null);
      return;
    }
    startTelegramBridge();
    const alreadyPaired = (loadUserSettings().telegram?.approvedUserIds?.length ?? 0) > 0;
    if (!alreadyPaired) {
      setShowTelegramPairModal(true);
      setTelegramPairError(null);
      setMessages((p) => [
        ...p,
        {
          type: "assistant",
          content:
            "Telegram polling started. In Telegram, DM your bot and send /pair. Copy the code, then enter it below.",
          timestamp: new Date(),
        },
      ]);
    } else {
      setMessages((p) => [
        ...p,
        {
          type: "assistant",
          content: "Telegram polling is running. Your chat is already paired.",
          timestamp: new Date(),
        },
      ]);
    }
  }, [openApiKeyModal, startTelegramBridge]);
  return { beginTelegramFromConnect, submitTelegramPair, submitTelegramToken };
}
