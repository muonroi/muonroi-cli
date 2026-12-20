/**
 * hooks/use-model-credentials.ts — one job: own which model/session is picked and which providers can
 * be used: model-picker + session-picker state, the providers that have credentials (keychain, env,
 * settings, OAuth, custom providers), the API-key prompt and the OAuth sign-in state.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useModelPicker } from "../../hooks/use-model-picker.js";
import { useSessionPicker } from "../../hooks/use-session-picker.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderId } from "../../../providers/types.js";
import { getCustomProviders } from "../../../providers/custom/config.js";
import { getConfiguredProviders } from "../../../providers/keychain.js";
import { resolvePickerProviders } from "../../picker-providers.js";
import { getCatalogProviderIds, getModelsForProvider } from "../../../models/registry.js";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import { statusBarStore } from "../../../state/status-bar-store.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";

// Splash UX: the curated primary providers surfaced in the picker. Other
// providers (openai/anthropic/ollama) keep working programmatically when the
// router picks them, but the user-facing picker hides them so the user cannot
// enable a provider we are not actively maintaining UX for. This is the only
// copy (app.tsx's duplicate was dead and removed in the UI split). siliconflow/
// google were removed from ProviderId, so they MUST NOT appear here (they
// render as dead "no key" chips).
// Hoisted to module-level so React useEffect deps stay stable across renders.
const SPLASH_PROVIDERS: readonly ProviderId[] = ["deepseek", "zai", "opencode-go", "xai"];

export interface ModelCredentialsParams {
  agent: Agent;
}

export function useModelCredentials(params: ModelCredentialsParams) {
  const { agent } = params;
  const {
    model,
    setModel,
    showModelPicker,
    setShowModelPicker,
    modelPickerIndex,
    setModelPickerIndex,
    modelSearchQuery,
    setModelSearchQuery,
    configuredProviders,
    setConfiguredProviders,
    disabledProviders,
    setDisabledProvidersState,
    defaultProvider,
    setDefaultProviderState,
    disabledModels,
    setDisabledModelsState,
    modelPickerFocus,
    setModelPickerFocus,
    providerChipIndex,
    setProviderChipIndex,
    providerChipIndexRef,
    reasoningEffortByModel,
    setReasoningEffortByModel,
  } = useModelPicker(agent.getModel());
  const {
    showSessionPicker,
    setShowSessionPicker,
    sessionPickerIndex,
    setSessionPickerIndex,
    sessionPickerIndexRef,
    sessions: sessionPickerList,
    setSessions: setSessionPickerList,
  } = useSessionPicker();
  const modelRef = useRef(model);

  const [providersWithKey, setProvidersWithKey] = useState<ReadonlySet<ProviderId>>(() => new Set());
  const refreshProvidersWithKey = useCallback(async () => {
    try {
      // Use the broader check: keychain + env vars + settings.json + OAuth.
      // listStoredProviders only sees keychain, which falsely shows "no key"
      // for users who set keys via env/settings.
      // Custom providers are credentialed by their own variable (never the official key policy), so they
      // join here and not in getConfiguredProviders, which feeds worker/council selection (non-goal).
      const customWithKey = getCustomProviders()
        .filter((p) => process.env[p.apiKeyEnv]?.trim())
        .map((p) => p.name as ProviderId);
      const configured = [...(await getConfiguredProviders()), ...customWithKey];
      // Surface every credentialed provider that has catalog models (e.g. an
      // OAuth-authenticated OpenAI) in the picker — not just the curated splash
      // set. Previously configuredProviders stayed pinned to SPLASH_PROVIDERS,
      // so OAuth providers worked at the routing layer but could never be
      // selected in /models. Splash providers stay listed even with no key so
      // the user can still press `k` to add one.
      setConfiguredProviders(
        resolvePickerProviders(
          SPLASH_PROVIDERS,
          configured,
          (p) => getModelsForProvider(p).length > 0,
          // Catalog-derived, so a provider that ships models is reachable in the
          // picker BEFORE it has credentials. openai was invisible until signed
          // in, and this picker is the only place to sign in — see
          // resolvePickerProviders.
          getCatalogProviderIds() as ProviderId[],
        ),
      );
      setProvidersWithKey(new Set(configured));
    } catch (err) {
      // This resets every chip to "no key — press K". Silently, that reads as
      // "the key I just set was not saved" when the credentials are in fact on
      // disk and only the lookup failed — so say so instead of swallowing it.
      console.error(
        `[providers] credential lookup failed; chips will show no key: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      setConfiguredProviders([...SPLASH_PROVIDERS]);
      setProvidersWithKey(new Set());
    }
  }, [setConfiguredProviders]);

  useEffect(() => {
    let cancelled = false;
    // Paint the curated splash providers immediately, then replace with the
    // resolved list (splash ∪ configured-with-models) once the async credential
    // check completes. The modal shows a "(no key)" badge and lets the user
    // press `k` to set a key without leaving the TUI.
    setConfiguredProviders([...SPLASH_PROVIDERS]);
    if (!cancelled) void refreshProvidersWithKey();
    return () => {
      cancelled = true;
    };
  }, [setConfiguredProviders, refreshProvidersWithKey]);

  const [apiKeyPrompt, setApiKeyPrompt] = useState<ApiKeyPromptState | null>(null);

  // ── OAuth subscription login (browser-based) for openai / xai ───────────
  // A successful OAuth login keeps any stored API key as a backup.
  // Runs the registry login() flow, which
  // opens the browser and resolves when the loopback callback completes.
  const [oauthProviders, setOAuthProviders] = useState<ReadonlySet<ProviderId>>(() => new Set());
  const [oauthLogin, setOAuthLogin] = useState<{ provider: ProviderId; error: string | null } | null>(null);
  const oauthCancelRef = useRef(false);
  // Aborts the in-flight sign-in itself, not just the UI's interest in it —
  // see cancelProviderOAuth.
  const oauthAbortRef = useRef<AbortController | null>(null);

  // Populate the OAuth-capable provider set once, from the OAuth registry.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const { listOAuthProviderIds } = await import("../../../providers/auth/registry.js");
        const ids = await listOAuthProviderIds();
        if (alive) setOAuthProviders(new Set(ids as ProviderId[]));
      } catch {
        /* registry unavailable — no OAuth affordance */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const cancelProviderOAuth = useCallback(() => {
    oauthCancelRef.current = true;
    // Esc used to close the card and leave the sign-in running: its loopback
    // server kept port 1455/1457 for the full 5-minute callback timeout, so the
    // next attempt could not bind and only restarting the CLI recovered it.
    // Abort ends the flow, which closes the server and frees the port now.
    oauthAbortRef.current?.abort();
    oauthAbortRef.current = null;
    setOAuthLogin(null);
  }, []);

  // Report the actual main model. Worker selection does not replace main.
  useEffect(() => {
    return statusBarStore.subscribe((s) => {
      if (s.model) setModel(agent.getModel());
    });
  }, [agent, setModel]);
  return {
    model,
    setModel,
    showModelPicker,
    setShowModelPicker,
    modelPickerIndex,
    setModelPickerIndex,
    modelSearchQuery,
    setModelSearchQuery,
    configuredProviders,
    disabledProviders,
    setDisabledProvidersState,
    defaultProvider,
    setDefaultProviderState,
    disabledModels,
    setDisabledModelsState,
    modelPickerFocus,
    setModelPickerFocus,
    providerChipIndex,
    setProviderChipIndex,
    providerChipIndexRef,
    reasoningEffortByModel,
    setReasoningEffortByModel,
    showSessionPicker,
    setShowSessionPicker,
    sessionPickerIndex,
    setSessionPickerIndex,
    sessionPickerIndexRef,
    sessionPickerList,
    setSessionPickerList,
    modelRef,
    providersWithKey,
    refreshProvidersWithKey,
    apiKeyPrompt,
    setApiKeyPrompt,
    oauthProviders,
    oauthLogin,
    setOAuthLogin,
    oauthCancelRef,
    oauthAbortRef,
    cancelProviderOAuth,
  };
}
