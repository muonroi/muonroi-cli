/**
 * keys/pickers.ts — one job: handle keys while a picker owns the keyboard: the session picker,
 * the model picker (models / provider chips / search), the wallet picker and the sandbox picker.
 */
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, SetStateAction } from "react";
import { PASS } from "./pass.js";
import type { ToastLevel } from "../../components/Toast.js";
import { getSandboxVisibleRows, WALLET_ROWS } from "../../constants.js";
import type { LiveRef, LiveUpdate } from "../../live-state.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import type { AppProps, WalletDisplayInfo } from "../../types.js";
import { isEscapeKey } from "../../utils/modal.js";
import { relaunchWithSession } from "../../utils/relaunch.js";
import { sanitizeSecretInput } from "../../utils/secret-input.js";
import type { ProviderId } from "../../../providers/types.js";
import type { ResumeEntry } from "../../../types/index.js";
import type { SandboxMode, SandboxSettings } from "../../../utils/settings";

export interface PickerKeyCtx {
  apiKeyPrompt: ApiKeyPromptState | null;
  applySandboxMode: (next: SandboxMode) => void;
  applySandboxSettings: (next: SandboxSettings) => void;
  cancelProviderOAuth: () => void;
  configuredProviders: ProviderId[];
  oauthLogin: { provider: ProviderId; error: string | null } | null;
  oauthProviders: ReadonlySet<ProviderId>;
  onRelaunch: AppProps["onRelaunch"];
  providerChipIndexRef: LiveRef<number>;
  providersWithKey: ReadonlySet<ProviderId>;
  pushToast: (level: ToastLevel, text: string) => void;
  sandboxMode: SandboxMode;
  sandboxSettings: SandboxSettings;
  sandboxSettingsEditBuffer: string;
  sandboxSettingsEditing: string | null;
  sandboxSettingsFocusIndexRef: LiveRef<number>;
  sessionPickerIndexRef: LiveRef<number>;
  sessionPickerList: ResumeEntry[];
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
  setAsDefaultProvider: (provider: ProviderId) => void;
  setModelPickerFocus: Dispatch<SetStateAction<"models" | "providers">>;
  setModelSearchQuery: Dispatch<SetStateAction<string>>;
  setProviderChipIndex: (update: LiveUpdate<number>) => void;
  setSandboxSettingsEditBuffer: Dispatch<SetStateAction<string>>;
  setSandboxSettingsEditing: Dispatch<SetStateAction<string | null>>;
  setSandboxSettingsFocusIndex: (update: LiveUpdate<number>) => void;
  setSessionPickerIndex: (update: LiveUpdate<number>) => void;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
  setShowSandboxPicker: Dispatch<SetStateAction<boolean>>;
  setShowSessionPicker: Dispatch<SetStateAction<boolean>>;
  setShowWalletPicker: Dispatch<SetStateAction<boolean>>;
  setWalletFocusIndex: (update: LiveUpdate<number>) => void;
  setWalletSettings: Dispatch<SetStateAction<Record<string, unknown>>>;
  showModelPicker: boolean;
  showSandboxPicker: boolean;
  showSessionPicker: boolean;
  showWalletPicker: boolean;
  startProviderOAuth: (provider: ProviderId, activateAfterLogin?: boolean) => Promise<void>;
  submitProviderKey: () => Promise<void>;
  toggleProviderEnabled: (provider: ProviderId) => void;
  walletDisplayInfo: WalletDisplayInfo;
  walletFocusIndexRef: LiveRef<number>;
  walletSettings: Record<string, unknown>;
}

export function handleSessionPickerKey(
  key: KeyEvent,
  ctx: PickerKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    onRelaunch,
    pushToast,
    sessionPickerIndexRef,
    sessionPickerList,
    setSessionPickerIndex,
    setShowSessionPicker,
    showSessionPicker,
  } = ctx;
  if (showSessionPicker && modalOwnsKeyboard(modalOwnerNow, "session-picker")) {
    if (isEscapeKey(key)) {
      setShowSessionPicker(false);
      return;
    }
    if (key.name === "up") {
      setSessionPickerIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setSessionPickerIndex((i) => Math.min(Math.max(0, sessionPickerList.length - 1), i + 1));
      return;
    }
    if (key.name === "return") {
      const picked = sessionPickerList[sessionPickerIndexRef.current];
      if (!picked) {
        setShowSessionPicker(false);
        return;
      }
      // Close the modal first so the toast renders before the spawn.
      setShowSessionPicker(false);
      pushToast("info", `Resuming session ${picked.id}… restarting CLI`);
      // Defer to the next tick so OpenTUI flushes the toast frame, then hand
      // off to onRelaunch — which tears down the renderer + restores the
      // terminal (raw mode / mouse tracking / alt-screen) and supervises the
      // child. Doing the spawn here directly (the old relaunchWithSession
      // call) skipped that teardown and dropped the user to a corrupted
      // shell prompt. Fall back to the legacy path only if no handler wired.
      setTimeout(() => {
        try {
          if (onRelaunch) {
            onRelaunch(picked.resumeId);
          } else {
            relaunchWithSession(picked.resumeId);
          }
        } catch (err) {
          console.error(`[session-picker] relaunch failed: ${(err as Error)?.message ?? err}`);
          pushToast("error", `Resume failed: ${(err as Error)?.message ?? err}`);
        }
      }, 50);
      return;
    }
    return;
  }
  return PASS;
}

export function handleModelPickerKey(
  key: KeyEvent,
  ctx: PickerKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    apiKeyPrompt,
    cancelProviderOAuth,
    configuredProviders,
    oauthLogin,
    oauthProviders,
    providerChipIndexRef,
    providersWithKey,
    setApiKeyPrompt,
    setAsDefaultProvider,
    setModelPickerFocus,
    setModelSearchQuery,
    setProviderChipIndex,
    setShowModelPicker,
    showModelPicker,
    startProviderOAuth,
    submitProviderKey,
    toggleProviderEnabled,
  } = ctx;
  if (showModelPicker && modalOwnsKeyboard(modalOwnerNow, "model-picker")) {
    // Sub-modal: OAuth login in progress (browser-based). Only Esc (cancel)
    // is actionable — the flow completes via the browser/loopback callback.
    if (oauthLogin) {
      if (isEscapeKey(key)) {
        cancelProviderOAuth();
        return;
      }
      return;
    }
    // Sub-modal: API key prompt for the focused provider.
    if (apiKeyPrompt) {
      if (apiKeyPrompt.saving) return;
      if (isEscapeKey(key)) {
        setApiKeyPrompt(null);
        return;
      }
      if (key.name === "return") {
        void submitProviderKey();
        return;
      }
      if (apiKeyPrompt.step === "scope") {
        if (key.name === "up" || key.name === "1") {
          setApiKeyPrompt((s) => (s ? { ...s, workspaceScoped: true } : s));
        } else if (key.name === "down" || key.name === "2") {
          setApiKeyPrompt((s) => (s ? { ...s, workspaceScoped: false } : s));
        }
        return;
      }
      if (key.name === "backspace") {
        // Functional updater: a burst of keystrokes (paste, or the harness
        // delivering type() synchronously) batches before React re-renders,
        // so reading apiKeyPrompt.value from the closure would be stale.
        setApiKeyPrompt((s) => (s ? { ...s, value: s.value.slice(0, -1), error: null } : s));
        return;
      }
      // Ctrl+R toggles plaintext reveal so the user can verify a pasted key.
      if (key.name === "r" && key.ctrl && !key.meta && (!apiKeyPrompt.step || apiKeyPrompt.step === "key")) {
        setApiKeyPrompt((s) => (s ? { ...s, reveal: !s.reveal } : s));
        return;
      }
      if (key.sequence && !key.ctrl && !key.meta) {
        // Terminal paste sometimes arrives as one chunk (40-100 chars for
        // an API key) through the keydown path rather than the bracketed-
        // paste handler. sanitizeSecretInput strips guards/control/whitespace.
        const cleaned = sanitizeSecretInput(key.sequence);
        if (cleaned.length === 0) return;
        setApiKeyPrompt((s) => (s ? { ...s, value: s.value + cleaned, error: null } : s));
        return;
      }
      return;
    }
    if (isEscapeKey(key)) {
      setShowModelPicker(false);
      setModelSearchQuery("");
      setModelPickerFocus("providers");
      return;
    }
    if (configuredProviders.length === 0) return;
    if (key.name === "up") {
      setProviderChipIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setProviderChipIndex((i) => Math.min(configuredProviders.length - 1, i + 1));
      return;
    }
    if (key.name === "k") {
      const p = configuredProviders[providerChipIndexRef.current];
      if (p) setApiKeyPrompt({ provider: p, value: "", error: null });
      return;
    }
    if (key.name === "o") {
      const p = configuredProviders[providerChipIndexRef.current];
      if (p && oauthProviders.has(p)) void startProviderOAuth(p);
      return;
    }
    if (key.name === "space" || key.sequence === " ") {
      const p = configuredProviders[providerChipIndexRef.current];
      if (p && providersWithKey.has(p)) toggleProviderEnabled(p);
      return;
    }
    if (key.name === "d" || key.name === "return") {
      const p = configuredProviders[providerChipIndexRef.current];
      if (!p) return;
      // Enter means "use this provider". With credentials that means making
      // it the default; with none it means signing in, which is the only
      // useful thing left to do on the row (Enter was a dead key there).
      // /login is gone, so this picker is the single auth surface: K adds a
      // key, Enter signs in via OAuth where the provider supports it.
      if (providersWithKey.has(p)) setAsDefaultProvider(p);
      else if (oauthProviders.has(p)) void startProviderOAuth(p, true);
      else setApiKeyPrompt({ provider: p, value: "", error: null, activateAfterSave: true });
      return;
    }
    return;
  }
  return PASS;
}

export function handleWalletPickerKey(
  key: KeyEvent,
  ctx: PickerKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    setShowWalletPicker,
    setWalletFocusIndex,
    setWalletSettings,
    showWalletPicker,
    walletDisplayInfo,
    walletFocusIndexRef,
    walletSettings,
  } = ctx;
  if (showWalletPicker && modalOwnsKeyboard(modalOwnerNow, "wallet-picker")) {
    if (isEscapeKey(key)) {
      setShowWalletPicker(false);
      return;
    }
    if (key.name === "up") {
      setWalletFocusIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setWalletFocusIndex((i) => Math.min(WALLET_ROWS.length - 1, i + 1));
      return;
    }

    const focusedWalletRow = WALLET_ROWS[walletFocusIndexRef.current];
    if (!focusedWalletRow || focusedWalletRow.type === "readonly") return;

    if (key.name === "left" || key.name === "right") {
      const options = focusedWalletRow.getOptions!();
      const current = focusedWalletRow.getDisplay(walletSettings, walletDisplayInfo);
      const idx = options.indexOf(current);
      const next =
        key.name === "right" ? options[Math.min(options.length - 1, idx + 1)] : options[Math.max(0, idx - 1)];
      if (next && next !== current && focusedWalletRow.apply) {
        const patch = focusedWalletRow.apply(walletSettings, next);
        setWalletSettings({ ...walletSettings, ...patch });
      }
      return;
    }

    if (key.name === "return") {
      const options = focusedWalletRow.getOptions!();
      const current = focusedWalletRow.getDisplay(walletSettings, walletDisplayInfo);
      const idx = options.indexOf(current);
      const next = options[(idx + 1) % options.length];
      if (next && focusedWalletRow.apply) {
        const patch = focusedWalletRow.apply(walletSettings, next);
        setWalletSettings({ ...walletSettings, ...patch });
      }
      return;
    }
    return;
  }
  return PASS;
}

export function handleSandboxPickerKey(
  key: KeyEvent,
  ctx: PickerKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    applySandboxMode,
    applySandboxSettings,
    sandboxMode,
    sandboxSettings,
    sandboxSettingsEditBuffer,
    sandboxSettingsEditing,
    sandboxSettingsFocusIndexRef,
    setSandboxSettingsEditBuffer,
    setSandboxSettingsEditing,
    setSandboxSettingsFocusIndex,
    setShowSandboxPicker,
    showSandboxPicker,
  } = ctx;
  if (showSandboxPicker && modalOwnsKeyboard(modalOwnerNow, "sandbox-picker")) {
    const visibleRows = getSandboxVisibleRows(sandboxMode);

    if (sandboxSettingsEditing) {
      if (isEscapeKey(key)) {
        setSandboxSettingsEditing(null);
        setSandboxSettingsEditBuffer("");
        return;
      }
      if (key.name === "return") {
        const row = visibleRows.find((r) => r.key === sandboxSettingsEditing);
        if (row) {
          const result = row.apply(sandboxMode, sandboxSettings, sandboxSettingsEditBuffer.trim());
          if (result.mode !== undefined) applySandboxMode(result.mode);
          if (result.settings) applySandboxSettings({ ...sandboxSettings, ...result.settings });
        }
        setSandboxSettingsEditing(null);
        setSandboxSettingsEditBuffer("");
        return;
      }
      if (key.name === "backspace") {
        setSandboxSettingsEditBuffer((b) => b.slice(0, -1));
        return;
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        setSandboxSettingsEditBuffer((b) => b + key.sequence);
        return;
      }
      return;
    }

    if (isEscapeKey(key)) {
      setShowSandboxPicker(false);
      return;
    }
    if (key.name === "up") {
      setSandboxSettingsFocusIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setSandboxSettingsFocusIndex((i) => Math.min(visibleRows.length - 1, i + 1));
      return;
    }

    const focusedRow = visibleRows[sandboxSettingsFocusIndexRef.current];
    if (!focusedRow) return;

    if (focusedRow.type === "toggle" && (key.name === "left" || key.name === "right")) {
      const options = focusedRow.getOptions!();
      const current = focusedRow.getDisplay(sandboxMode, sandboxSettings);
      const idx = options.indexOf(current);
      const next =
        key.name === "right" ? options[Math.min(options.length - 1, idx + 1)] : options[Math.max(0, idx - 1)];
      if (next && next !== current) {
        const result = focusedRow.apply(sandboxMode, sandboxSettings, next);
        if (result.mode !== undefined) applySandboxMode(result.mode);
        if (result.settings) applySandboxSettings({ ...sandboxSettings, ...result.settings });
      }
      return;
    }

    if (key.name === "return") {
      if (focusedRow.type === "toggle") {
        const options = focusedRow.getOptions!();
        const current = focusedRow.getDisplay(sandboxMode, sandboxSettings);
        const idx = options.indexOf(current);
        const next = options[(idx + 1) % options.length];
        const result = focusedRow.apply(sandboxMode, sandboxSettings, next);
        if (result.mode !== undefined) applySandboxMode(result.mode);
        if (result.settings) applySandboxSettings({ ...sandboxSettings, ...result.settings });
      } else {
        setSandboxSettingsEditing(focusedRow.key);
        const current = sandboxSettings[focusedRow.key as keyof SandboxSettings];
        setSandboxSettingsEditBuffer(
          Array.isArray(current) ? current.join(", ") : current != null ? String(current) : "",
        );
      }
      return;
    }
    return;
  }
  return PASS;
}
