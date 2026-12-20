/**
 * hooks/use-api-key-modal.ts — one job: open, close and submit the API-key modal (validate, store the key,
 * update the agent and the has-key flag).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { getTelegramBotToken, saveUserSettings } from "../../../utils/settings";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { TextareaRenderable } from "@opentui/core";

export interface ApiKeyModalParams {
  agent: Agent;
  apiKeyInputRef: RefObject<TextareaRenderable | null>;
  hasApiKeyRef: RefObject<boolean>;
  setApiKeyError: Dispatch<SetStateAction<string | null>>;
  setHasApiKey: Dispatch<SetStateAction<boolean>>;
  setShowApiKeyModal: Dispatch<SetStateAction<boolean>>;
  showApiKeyModalRef: RefObject<boolean>;
  startTelegramBridge: () => void;
}

export function useApiKeyModal(params: ApiKeyModalParams) {
  const {
    agent,
    apiKeyInputRef,
    hasApiKeyRef,
    setApiKeyError,
    setHasApiKey,
    setShowApiKeyModal,
    showApiKeyModalRef,
    startTelegramBridge,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const openApiKeyModal = useCallback(() => {
    showApiKeyModalRef.current = true;
    setApiKeyError(null);
    setShowApiKeyModal(true);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const closeApiKeyModal = useCallback(() => {
    showApiKeyModalRef.current = false;
    setApiKeyError(null);
    setShowApiKeyModal(false);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const submitApiKey = useCallback(() => {
    const apiKey = (apiKeyInputRef.current?.plainText || "").trim();
    if (!apiKey) {
      setApiKeyError("Enter an API key to continue.");
      return;
    }
    if (!apiKey.startsWith("xai-")) {
      setApiKeyError("API keys should start with xai-.");
      return;
    }

    saveUserSettings({ apiKey });
    agent.setApiKey(apiKey);
    hasApiKeyRef.current = true;
    showApiKeyModalRef.current = false;
    setHasApiKey(true);
    setApiKeyError(null);
    setShowApiKeyModal(false);
    apiKeyInputRef.current?.clear();
    if (getTelegramBotToken()) {
      startTelegramBridge();
    }
  }, [agent, startTelegramBridge]);
  return { openApiKeyModal, closeApiKeyModal, submitApiKey };
}
