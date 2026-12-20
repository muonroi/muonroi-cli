/**
 * hooks/use-provider-actions.ts — one job: the provider/model switching actions of the model picker:
 * enable/disable a provider, set the default provider (and its model), submit a provider API key, run a
 * provider OAuth sign-in, disable a model, and read/adjust per-model reasoning effort. Plain callbacks,
 * no effects: useProviderActions and useReasoningEffortActions are each a contiguous run of useAppLogic's
 * hooks called at its original spot (the paste-blocks setter sits between them in hook order); params
 * keep their original names so every deps array reads as before.
 */
import {
  getEffectiveReasoningEffort,
  getModelByTier,
  getModelsForProvider,
  getSupportedReasoningEfforts,
  normalizeModelId,
} from "../../../models/registry.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { getProviderCapabilities } from "../../../providers/capabilities.js";
import { saveProviderCredentials, workspaceIdError } from "../../../providers/credential-setup.js";
import { getCustomProvider } from "../../../providers/custom/config.js";
import { addCustomProvider, setCustomProviderKey } from "../../../providers/custom/manage.js";
import type { ProviderId } from "../../../providers/types.js";
import { statusBarStore } from "../../../state/status-bar-store.js";
import type { ReasoningEffort } from "../../../types/index";
import { logger } from "../../../utils/logger.js";
import {
  getDisabledModels,
  getDisabledProviders,
  isModelDisabled,
  isProviderDisabled,
  loadUserSettings,
  saveProjectSettings,
  saveUserSettings,
  setModelDisabled,
  setProviderDisabled,
} from "../../../utils/settings";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import { type Dispatch, type RefObject, type SetStateAction, useCallback } from "react";
import type { ToastLevel } from "../../components/Toast.js";

/**
 * The model the picker switches to when a provider is set as default: the first balanced/fast/premium
 * routable row, else any row, skipping models the user disabled (model-level only: the selection itself
 * re-enables the provider). Null when the provider has no enabled model.
 */
export function pickProviderDefaultModel(provider: ProviderId): string | null {
  const disabledModels = new Set(getDisabledModels());
  const enabled = (m: { id: string }) => !disabledModels.has(m.id);
  for (const tier of ["balanced", "fast", "premium"] as const) {
    const m = getModelByTier(tier, provider, enabled);
    if (m && m.provider === provider) return m.id;
  }
  return getModelsForProvider(provider).find(enabled)?.id ?? null;
}

/**
 * Enter/D on a provider chip: re-enable the provider, switch the agent, then persist the default. All or
 * nothing: when any step throws (the switch rejects the model, or a settings write refuses the file), the
 * steps already done are rolled back in reverse (saved defaults, agent model, provider re-enable) and the
 * error is shown as a toast. Returns the applied model id, or null.
 */
export function applyDefaultProviderSelection(
  provider: ProviderId,
  deps: { agent: Pick<Agent, "setModel" | "getModel">; pushToast: (level: ToastLevel, text: string) => void },
): string | null {
  const modelId = pickProviderDefaultModel(provider);
  if (!modelId) {
    deps.pushToast("error", `${provider} has no enabled model. Re-enable one of its models in /providers.`);
    return null;
  }
  const previousModel = deps.agent.getModel();
  const { defaultModel, defaultProvider } = loadUserSettings();
  const wasDisabled = isProviderDisabled(provider);
  const undo: Array<{ step: string; run: () => void }> = [];
  try {
    // Re-enable BEFORE switching: the switch validates against the disabled lists.
    if (wasDisabled) {
      setProviderDisabled(provider, false);
      undo.push({ step: "provider re-enable", run: () => setProviderDisabled(provider, true) });
    }
    deps.agent.setModel(modelId);
    undo.push({ step: "agent model", run: () => deps.agent.setModel(previousModel) });
    saveUserSettings({ defaultModel: modelId, defaultProvider: provider });
    undo.push({ step: "user defaults", run: () => saveUserSettings({ defaultModel, defaultProvider }) });
    saveProjectSettings({ model: modelId });
    return modelId;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("ui", `[providers] switching to ${provider} (${modelId}) failed: ${message}`);
    for (const { step, run } of undo.reverse()) {
      try {
        run();
      } catch (rollbackErr) {
        logger.error("ui", `[providers] rollback of ${step} after a failed switch to ${provider} failed`, {
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          previousModel,
        });
      }
    }
    deps.pushToast("error", `Cannot switch to ${provider}: ${message}`);
    return null;
  }
}

export interface ProviderActionsParams {
  agent: Agent;
  apiKeyPrompt: ApiKeyPromptState | null;
  oauthAbortRef: RefObject<AbortController | null>;
  oauthCancelRef: RefObject<boolean>;
  pushToast: (level: ToastLevel, text: string) => void;
  refreshProvidersWithKey: () => Promise<void>;
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
  setDefaultProviderState: Dispatch<SetStateAction<ProviderId | null>>;
  setDisabledModelsState: Dispatch<SetStateAction<string[]>>;
  setDisabledProvidersState: Dispatch<SetStateAction<ProviderId[]>>;
  setModel: Dispatch<SetStateAction<string>>;
  setModelPickerIndex: Dispatch<SetStateAction<number>>;
  setOAuthLogin: Dispatch<SetStateAction<{ provider: ProviderId; error: string | null } | null>>;
  setReasoningEffortByModel: Dispatch<SetStateAction<Record<string, ReasoningEffort>>>;
}

export function useProviderActions(params: ProviderActionsParams) {
  const {
    agent,
    apiKeyPrompt,
    oauthAbortRef,
    oauthCancelRef,
    pushToast,
    refreshProvidersWithKey,
    setApiKeyPrompt,
    setDefaultProviderState,
    setDisabledModelsState,
    setDisabledProvidersState,
    setModel,
    setModelPickerIndex,
    setOAuthLogin,
    setReasoningEffortByModel,
  } = params;
  const toggleProviderEnabled = useCallback(
    (provider: ProviderId) => {
      setDisabledProvidersState((prev) => {
        const isDisabled = prev.includes(provider);
        const next = setProviderDisabled(provider, !isDisabled);
        return next;
      });
      setModelPickerIndex(0);
    },
    [setModelPickerIndex, setDisabledProvidersState],
  );

  const setAsDefaultProvider = useCallback(
    (provider: ProviderId) => {
      const modelId = applyDefaultProviderSelection(provider, { agent, pushToast });
      if (!modelId) return;
      setDisabledProvidersState(getDisabledProviders());
      setDefaultProviderState(provider);
      setModel(agent.getModel());
      statusBarStore.setState({ model: agent.getModel(), provider });
    },
    [agent, pushToast, setDisabledProvidersState, setDefaultProviderState, setModel],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setApiKeyPrompt is a stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const submitProviderKey = useCallback(async () => {
    if (!apiKeyPrompt) return;
    if (apiKeyPrompt.saving) return;
    // A custom provider (new via /provider add, or K on its chip): probe with the typed key, then store
    // it under the provider's own variable. No 20-char minimum and no workspace step: the endpoint is
    // user-defined. Errors from manage.ts never contain the key (it is enrolled and redacted).
    if (apiKeyPrompt.customAdd || getCustomProvider(apiKeyPrompt.provider)) {
      const key = apiKeyPrompt.value.trim();
      if (!key) {
        setApiKeyPrompt({ ...apiKeyPrompt, error: "Enter an API key to continue." });
        return;
      }
      setApiKeyPrompt({ ...apiKeyPrompt, saving: true, error: null });
      try {
        if (apiKeyPrompt.customAdd) {
          const cfg = await addCustomProvider({ ...apiKeyPrompt.customAdd, apiKey: key });
          pushToast("info", `Added custom provider ${cfg.name}; key stored as ${cfg.apiKeyEnv}.`);
        } else {
          await setCustomProviderKey(apiKeyPrompt.provider, key);
          pushToast("info", `Updated the key of custom provider ${apiKeyPrompt.provider}.`);
        }
        await refreshProvidersWithKey();
        if (apiKeyPrompt.activateAfterSave) setAsDefaultProvider(apiKeyPrompt.provider);
        setApiKeyPrompt(null);
      } catch (e) {
        console.error(`[providers] custom provider ${apiKeyPrompt.provider} setup failed: ${(e as Error).message}`);
        setApiKeyPrompt({ ...apiKeyPrompt, saving: false, error: (e as Error).message });
      }
      return;
    }
    const step = apiKeyPrompt.step ?? "key";
    const setup = getProviderCapabilities(apiKeyPrompt.provider).workspaceSetup();
    const key = step === "key" ? apiKeyPrompt.value.trim() : apiKeyPrompt.apiKey!;
    if (!key || key.length < 20) {
      setApiKeyPrompt({ ...apiKeyPrompt, error: "API key must contain at least 20 characters" });
      return;
    }
    if (step === "key" && setup) {
      setApiKeyPrompt({
        ...apiKeyPrompt,
        apiKey: key,
        value: "",
        step: "scope",
        workspaceScoped: false,
        reveal: false,
        error: null,
      });
      return;
    }
    if (step === "scope" && !apiKeyPrompt.workspaceScoped) {
      setApiKeyPrompt({ ...apiKeyPrompt, step: "workspace", value: "", error: null });
      return;
    }
    if (step === "workspace") {
      const error = workspaceIdError(apiKeyPrompt.provider, apiKeyPrompt.value);
      if (error) {
        setApiKeyPrompt({ ...apiKeyPrompt, error });
        return;
      }
    }
    setApiKeyPrompt({ ...apiKeyPrompt, saving: true, error: null });
    try {
      const ok = await saveProviderCredentials(
        apiKeyPrompt.provider,
        {
          apiKey: key,
          ...(step === "workspace" ? { workspaceId: apiKeyPrompt.value.trim() } : {}),
        },
        agent,
      );
      if (!ok) {
        setApiKeyPrompt({ ...apiKeyPrompt, saving: false, error: "Could not store credentials. Please retry setup." });
        return;
      }
      // Same reason as the OAuth path: boot skips a provider with no
      // credentials, so without this the key is stored but the provider stays
      // unusable until the next start.
      const { rewarmProviderFactory } = await import("../../../providers/warm.js");
      if (!(await rewarmProviderFactory(apiKeyPrompt.provider))) {
        throw new Error("Credentials saved, but the provider connection could not be rebuilt. Press Enter to retry.");
      }
      await refreshProvidersWithKey();
      if (apiKeyPrompt.activateAfterSave) setAsDefaultProvider(apiKeyPrompt.provider);
      setApiKeyPrompt(null);
    } catch (e) {
      console.error(`[providers] ${apiKeyPrompt.provider} credential setup failed: ${(e as Error).message}`);
      setApiKeyPrompt({ ...apiKeyPrompt, saving: false, error: (e as Error).message });
    }
  }, [apiKeyPrompt, refreshProvidersWithKey, setAsDefaultProvider, agent, pushToast]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: oauthAbortRef, oauthCancelRef, setOAuthLogin are stable setter/ref/callback from useAppLogic's useState/useRef (passed as params); deps kept byte-identical (hook-contract test)
  const startProviderOAuth = useCallback(
    async (provider: ProviderId, activateAfterLogin = false) => {
      oauthCancelRef.current = false;
      // Abort the PREVIOUS attempt's server before starting another: the
      // browser flow binds a loopback callback on a two-port set, so a
      // still-running one would make this attempt fail to bind.
      oauthAbortRef.current?.abort();
      const attempt = new AbortController();
      oauthAbortRef.current = attempt;
      setOAuthLogin({ provider, error: null });
      try {
        const { getOAuthProviderConfig } = await import("../../../providers/auth/registry.js");
        const cfg = await getOAuthProviderConfig(provider);
        if (!cfg) {
          setOAuthLogin({ provider, error: "OAuth is not available for this provider." });
          return;
        }
        // No allowManualCodePaste here: OpenTUI owns stdin. A flow that reads
        // it takes every keystroke from the TUI and its readline close() leaves
        // stdin paused — the "TUI is dead after signing in" bug.
        const tokens = await cfg.provider.login({ signal: attempt.signal });
        if (attempt.signal.aborted || oauthCancelRef.current) return;
        const { saveTokens } = await import("../../../providers/auth/token-store.js");
        await saveTokens(provider, tokens);
        // Keep the configured API key as a subscription fallback.
        // The factory bakes in the auth it saw when it was built, so the tokens
        // we just saved reach nothing until it is rebuilt — that is why signing
        // in only took effect after restarting the session.
        try {
          const { rewarmProviderFactory } = await import("../../../providers/warm.js");
          await rewarmProviderFactory(provider);
          if (agent.getProviderId() === provider) await agent.refreshAuthentication();
        } catch (err) {
          console.error(
            `[providers] ${provider} signed in but its factory could not be rebuilt; a restart may be needed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        await refreshProvidersWithKey();
        if (attempt.signal.aborted || oauthCancelRef.current) return;
        if (activateAfterLogin) setAsDefaultProvider(provider);
        setOAuthLogin(null);
        pushToast(
          "info",
          activateAfterLogin
            ? `Signed in to ${cfg.displayName}. Active model: ${agent.getModel()}.`
            : `Signed in to ${cfg.displayName}. Select a model to use this provider.`,
        );
      } catch (e) {
        if (attempt.signal.aborted || oauthCancelRef.current) return;
        logger.warn("ui", "Provider OAuth sign-in failed", { providerId: provider, error: (e as Error).message });
        setOAuthLogin({ provider, error: (e as Error).message });
      }
    },
    [refreshProvidersWithKey, setAsDefaultProvider, pushToast, agent],
  );

  const toggleModelDisabled = useCallback(
    (modelId: string) => {
      const disabled = isModelDisabled(modelId);
      const next = setModelDisabled(modelId, !disabled);
      setDisabledModelsState(next);
    },
    [setDisabledModelsState],
  );

  const setReasoningEfforts = useCallback(
    (next: Record<string, ReasoningEffort>) => {
      setReasoningEffortByModel(next);
      saveUserSettings({ reasoningEffortByModel: next });
    },
    [setReasoningEffortByModel],
  );
  return {
    setReasoningEfforts,
    setAsDefaultProvider,
    startProviderOAuth,
    submitProviderKey,
    toggleProviderEnabled,
    toggleModelDisabled,
  };
}

export interface ReasoningEffortActionsParams {
  reasoningEffortByModel: Record<string, ReasoningEffort>;
  setReasoningEfforts: (next: Record<string, ReasoningEffort>) => void;
}

export function useReasoningEffortActions(params: ReasoningEffortActionsParams) {
  const { reasoningEffortByModel, setReasoningEfforts } = params;
  const getModelReasoningEffort = useCallback(
    (modelId: string): ReasoningEffort | undefined => {
      const normalizedModelId = normalizeModelId(modelId);
      return getEffectiveReasoningEffort(normalizedModelId, reasoningEffortByModel[normalizedModelId]);
    },
    [reasoningEffortByModel],
  );

  const adjustModelReasoningEffort = useCallback(
    (modelId: string, direction: -1 | 1) => {
      const normalizedModelId = normalizeModelId(modelId);
      const supported = getSupportedReasoningEfforts(normalizedModelId);
      if (supported.length === 0) return;

      const current = getModelReasoningEffort(normalizedModelId);

      if (!current) {
        if (direction > 0) {
          setReasoningEfforts({ ...reasoningEffortByModel, [normalizedModelId]: supported[0] });
        }
        return;
      }

      const currentIndex = supported.indexOf(current);
      if (direction < 0 && currentIndex <= 0) {
        const { [normalizedModelId]: _, ...rest } = reasoningEffortByModel;
        setReasoningEfforts(rest);
      } else {
        const nextIndex = direction < 0 ? currentIndex - 1 : Math.min(supported.length - 1, currentIndex + 1);
        setReasoningEfforts({ ...reasoningEffortByModel, [normalizedModelId]: supported[nextIndex] });
      }
    },
    [getModelReasoningEffort, reasoningEffortByModel, setReasoningEfforts],
  );
  return { adjustModelReasoningEffort };
}
