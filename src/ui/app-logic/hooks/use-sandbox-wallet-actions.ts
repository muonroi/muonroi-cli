/**
 * hooks/use-sandbox-wallet-actions.ts — one job: apply sandbox / wallet choices and open their pickers,
 * plus the stored-MCP-server sync that heads the same run (it saves the list the MCP editor shows).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { saveMcpServers, type McpServerConfig, type SandboxMode, type SandboxSettings } from "../../../utils/settings";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { LiveUpdate } from "../../live-state.js";
import type { WalletDisplayInfo } from "../../types.js";

export interface SandboxWalletActionsParams {
  agent: Agent;
  setMcpServers: Dispatch<SetStateAction<McpServerConfig[]>>;
  setSandboxModeState: Dispatch<SetStateAction<SandboxMode>>;
  setSandboxSettingsEditBuffer: Dispatch<SetStateAction<string>>;
  setSandboxSettingsEditing: Dispatch<SetStateAction<string | null>>;
  setSandboxSettingsFocusIndex: (update: LiveUpdate<number>) => void;
  setSandboxSettingsState: Dispatch<SetStateAction<SandboxSettings>>;
  setShowSandboxPicker: Dispatch<SetStateAction<boolean>>;
  setShowWalletPicker: Dispatch<SetStateAction<boolean>>;
  setWalletDisplayInfo: Dispatch<SetStateAction<WalletDisplayInfo>>;
  setWalletFocusIndex: (update: LiveUpdate<number>) => void;
  setWalletSettings: Dispatch<SetStateAction<Record<string, unknown>>>;
  telegramAgentsRef: RefObject<Map<number, Agent>>;
}

export function useSandboxWalletActions(params: SandboxWalletActionsParams) {
  const {
    agent,
    setMcpServers,
    setSandboxModeState,
    setSandboxSettingsEditBuffer,
    setSandboxSettingsEditing,
    setSandboxSettingsFocusIndex,
    setSandboxSettingsState,
    setShowSandboxPicker,
    setShowWalletPicker,
    setWalletDisplayInfo,
    setWalletFocusIndex,
    setWalletSettings,
    telegramAgentsRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: setMcpServers is a stable useState setter from useMcpEditor hook
  const syncStoredMcpServers = useCallback((servers: McpServerConfig[]) => {
    setMcpServers(servers);
    saveMcpServers(servers);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: telegramAgentsRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  const applySandboxMode = useCallback(
    (next: SandboxMode) => {
      agent.setSandboxMode(next);
      for (const telegramAgent of telegramAgentsRef.current.values()) {
        telegramAgent.setSandboxMode(next);
      }
      setSandboxModeState(next);
      // sandboxMode settings removed — sandbox will be redesigned later
    },
    [agent],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: telegramAgentsRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  const applySandboxSettings = useCallback(
    (next: SandboxSettings) => {
      agent.setSandboxSettings(next);
      for (const telegramAgent of telegramAgentsRef.current.values()) {
        telegramAgent.setSandboxSettings(next);
      }
      setSandboxSettingsState(next);
      // sandbox settings removed — sandbox will be redesigned later
    },
    [agent],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const openSandboxPicker = useCallback(() => {
    setSandboxSettingsFocusIndex(0);
    setSandboxSettingsEditing(null);
    setSandboxSettingsEditBuffer("");
    setShowSandboxPicker(true);
  }, [setSandboxSettingsFocusIndex]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const openWalletPicker = useCallback(() => {
    setWalletFocusIndex(0);
    setWalletSettings({});
    setShowWalletPicker(true);
    // Wallet UI disabled — Stripe billing pending.
    setWalletDisplayInfo({ address: null, ethBalance: null, usdcBalance: null });
  }, [setWalletFocusIndex]);
  return { syncStoredMcpServers, applySandboxMode, applySandboxSettings, openSandboxPicker, openWalletPicker };
}
