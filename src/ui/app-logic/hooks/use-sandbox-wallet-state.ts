/**
 * hooks/use-sandbox-wallet-state.ts — one job: own the sandbox/agent-mode and wallet picker state
 * (visibility, settings, focus rows with their live refs, the edit buffer, the wallet display info).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useState } from "react";
import type { SandboxMode, SandboxSettings } from "../../../utils/settings";
import type { AgentMode } from "../../../types/index";
import { useLiveState } from "../../live-state.js";
import type { WalletDisplayInfo } from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface SandboxWalletStateParams {
  agent: Agent;
}

export function useSandboxWalletState(params: SandboxWalletStateParams) {
  const { agent } = params;
  const [sandboxMode, setSandboxModeState] = useState<SandboxMode>(agent.getSandboxMode());
  const [mode, setModeState] = useState<AgentMode>(agent.getMode());
  const [showSandboxPicker, setShowSandboxPicker] = useState(false);
  const [sandboxSettings, setSandboxSettingsState] = useState<SandboxSettings>(() => agent.getSandboxSettings());
  // Live (see live-state.ts): Enter/←/→ change the row the cursor is on.
  const [sandboxSettingsFocusIndex, setSandboxSettingsFocusIndex, sandboxSettingsFocusIndexRef] = useLiveState(0);
  const [sandboxSettingsEditing, setSandboxSettingsEditing] = useState<string | null>(null);
  const [sandboxSettingsEditBuffer, setSandboxSettingsEditBuffer] = useState("");
  const [showWalletPicker, setShowWalletPicker] = useState(false);
  const [walletSettings, setWalletSettings] = useState<Record<string, unknown>>({});
  const [walletFocusIndex, setWalletFocusIndex, walletFocusIndexRef] = useLiveState(0);
  const [walletDisplayInfo, setWalletDisplayInfo] = useState<WalletDisplayInfo>({
    address: null,
    ethBalance: null,
    usdcBalance: null,
  });
  return {
    sandboxMode,
    setSandboxModeState,
    mode,
    setModeState,
    showSandboxPicker,
    setShowSandboxPicker,
    sandboxSettings,
    setSandboxSettingsState,
    sandboxSettingsFocusIndex,
    setSandboxSettingsFocusIndex,
    sandboxSettingsFocusIndexRef,
    sandboxSettingsEditing,
    setSandboxSettingsEditing,
    sandboxSettingsEditBuffer,
    setSandboxSettingsEditBuffer,
    showWalletPicker,
    setShowWalletPicker,
    walletSettings,
    setWalletSettings,
    walletFocusIndex,
    setWalletFocusIndex,
    walletFocusIndexRef,
    walletDisplayInfo,
    setWalletDisplayInfo,
  };
}
