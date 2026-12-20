/**
 * hooks/use-modal-visibility-refs.ts — one job: mirror modal visibility (and the has-key flag) into the refs
 * that key handlers read synchronously, one effect per flag.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect, type RefObject } from "react";

export interface ModalVisibilityRefsParams {
  hasApiKey: boolean;
  hasApiKeyRef: RefObject<boolean>;
  showAgentsEditor: boolean;
  showAgentsEditorRef: RefObject<boolean>;
  showAgentsModal: boolean;
  showAgentsModalRef: RefObject<boolean>;
  showApiKeyModal: boolean;
  showApiKeyModalRef: RefObject<boolean>;
  showConnectModal: boolean;
  showConnectModalRef: RefObject<boolean>;
  showMcpEditor: boolean;
  showMcpEditorRef: RefObject<boolean>;
  showMcpModal: boolean;
  showMcpModalRef: RefObject<boolean>;
  showScheduleModal: boolean;
  showScheduleModalRef: RefObject<boolean>;
  showTelegramPairModal: boolean;
  showTelegramPairModalRef: RefObject<boolean>;
  showTelegramTokenModal: boolean;
  showTelegramTokenModalRef: RefObject<boolean>;
  showUpdateModal: boolean;
  showUpdateModalRef: RefObject<boolean>;
}

export function useModalVisibilityRefs(params: ModalVisibilityRefsParams) {
  const {
    hasApiKey,
    hasApiKeyRef,
    showAgentsEditor,
    showAgentsEditorRef,
    showAgentsModal,
    showAgentsModalRef,
    showApiKeyModal,
    showApiKeyModalRef,
    showConnectModal,
    showConnectModalRef,
    showMcpEditor,
    showMcpEditorRef,
    showMcpModal,
    showMcpModalRef,
    showScheduleModal,
    showScheduleModalRef,
    showTelegramPairModal,
    showTelegramPairModalRef,
    showTelegramTokenModal,
    showTelegramTokenModalRef,
    showUpdateModal,
    showUpdateModalRef,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    hasApiKeyRef.current = hasApiKey;
  }, [hasApiKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showApiKeyModalRef.current = showApiKeyModal;
  }, [showApiKeyModal]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: showConnectModalRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  useEffect(() => {
    showConnectModalRef.current = showConnectModal;
  }, [showConnectModal]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: showTelegramTokenModalRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  useEffect(() => {
    showTelegramTokenModalRef.current = showTelegramTokenModal;
  }, [showTelegramTokenModal]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: showTelegramPairModalRef is a stable setter/ref/callback from useTelegramRemnantState; deps kept byte-identical (hook-contract test)
  useEffect(() => {
    showTelegramPairModalRef.current = showTelegramPairModal;
  }, [showTelegramPairModal]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showMcpModalRef.current = showMcpModal;
  }, [showMcpModal]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showMcpEditorRef.current = showMcpEditor;
  }, [showMcpEditor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showAgentsModalRef.current = showAgentsModal;
  }, [showAgentsModal]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showAgentsEditorRef.current = showAgentsEditor;
  }, [showAgentsEditor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showScheduleModalRef.current = showScheduleModal;
  }, [showScheduleModal]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    showUpdateModalRef.current = showUpdateModal;
  }, [showUpdateModal]);
}
