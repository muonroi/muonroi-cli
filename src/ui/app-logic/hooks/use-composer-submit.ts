/**
 * hooks/use-composer-submit.ts — one job: build the composer's paste and submit handlers (ctx built inside
 * each memoized callback).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { PasteEvent, TextareaRenderable } from "@opentui/core";
import { handleComposerPaste, type PasteCtx } from "../composer/paste.js";
import { submitComposer, type SubmitCtx } from "../composer/submit.js";
import type { ActiveTurnState, FileMentionBlock, PasteBlock, QueuedMessage } from "../../types.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { ApiKeyPromptState } from "../../modals/model-picker-modal.js";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { CouncilCardState } from "../../components/council-question-card.js";

export interface ComposerSubmitParams {
  activeRunIdRef: RefObject<number>;
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  apiKeyPrompt: ApiKeyPromptState | null;
  clearLiveTurnUi: () => void;
  councilSteerModeRef: RefObject<boolean>;
  fileMentionBlocksRef: RefObject<FileMentionBlock[]>;
  getActiveModalInput: () => TextareaRenderable | null;
  handleCommand: (cmd: string) => boolean;
  hasApiKeyRef: RefObject<boolean>;
  historyDraftRef: RefObject<string>;
  historyIndexRef: RefObject<number>;
  inputHistoryRef: RefObject<string[]>;
  inputRef: RefObject<TextareaRenderable | null>;
  interruptedRunIdRef: RefObject<number | null>;
  isProcessingRef: RefObject<boolean>;
  modelRef: RefObject<string>;
  pasteBlocksRef: RefObject<PasteBlock[]>;
  pasteCounterRef: RefObject<number>;
  pendingCouncilQuestion: CouncilQuestionData | null;
  processMessage: (
    text: string,
    displayText?: string | undefined,
    images?: { path: string; mediaType: string; base64: string }[] | undefined,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  replacePasteBlocks: (next: PasteBlock[]) => void;
  scrollToBottom: () => void;
  scrollToBottomForced: () => void;
  setApiKeyPrompt: Dispatch<SetStateAction<ApiKeyPromptState | null>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | ((prev: CouncilCardState | null) => CouncilCardState | null) | null,
  ) => void;
  setCouncilSteerMode: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setModel: Dispatch<SetStateAction<string>>;
  setModelPickerIndex: Dispatch<SetStateAction<number>>;
  setPendingCouncilQuestionSync: (v: CouncilQuestionData | null) => void;
  setQueuedMessages: Dispatch<SetStateAction<string[]>>;
  setShowModelPicker: Dispatch<SetStateAction<boolean>>;
  setShowSlashMenuSync: (v: boolean | ((prev: boolean) => boolean)) => void;
  setSlashSearchQuery: Dispatch<SetStateAction<string>>;
}

export function useComposerSubmit(params: ComposerSubmitParams) {
  const {
    activeRunIdRef,
    activeTurnRef,
    agent,
    apiKeyPrompt,
    clearLiveTurnUi,
    councilSteerModeRef,
    fileMentionBlocksRef,
    getActiveModalInput,
    handleCommand,
    hasApiKeyRef,
    historyDraftRef,
    historyIndexRef,
    inputHistoryRef,
    inputRef,
    interruptedRunIdRef,
    isProcessingRef,
    modelRef,
    pasteBlocksRef,
    pasteCounterRef,
    pendingCouncilQuestion,
    processMessage,
    pushToast,
    queuedMessagesRef,
    replacePasteBlocks,
    scrollToBottom,
    scrollToBottomForced,
    setApiKeyPrompt,
    setCouncilCardStateSync,
    setCouncilSteerMode,
    setMessages,
    setModel,
    setModelPickerIndex,
    setPendingCouncilQuestionSync,
    setQueuedMessages,
    setShowModelPicker,
    setShowSlashMenuSync,
    setSlashSearchQuery,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: setApiKeyPrompt is useModelCredentials' useState setter (stable); deps kept byte-identical (hook-contract test)
  const handlePaste = useCallback(
    (event: PasteEvent) => {
      // Built inside the memoized callback: the bindings this render captured (deps below decide staleness).
      const ctx: PasteCtx = {
        apiKeyPrompt,
        getActiveModalInput,
        inputRef,
        pasteBlocksRef,
        pasteCounterRef,
        replacePasteBlocks,
        setApiKeyPrompt,
      };
      handleComposerPaste(event, ctx);
    },
    [apiKeyPrompt, replacePasteBlocks, getActiveModalInput],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: councilSteerModeRef, setCouncilSteerMode are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  const handleSubmit = useCallback(() => {
    // Built inside the memoized callback: the bindings this render captured (deps below decide staleness).
    const ctx: SubmitCtx = {
      activeRunIdRef,
      activeTurnRef,
      agent,
      clearLiveTurnUi,
      councilSteerModeRef,
      fileMentionBlocksRef,
      handleCommand,
      hasApiKeyRef,
      historyDraftRef,
      historyIndexRef,
      inputHistoryRef,
      inputRef,
      interruptedRunIdRef,
      isProcessingRef,
      modelRef,
      pasteBlocksRef,
      pendingCouncilQuestion,
      processMessage,
      pushToast,
      queuedMessagesRef,
      replacePasteBlocks,
      scrollToBottom,
      scrollToBottomForced,
      setCouncilCardStateSync,
      setCouncilSteerMode,
      setMessages,
      setModel,
      setModelPickerIndex,
      setPendingCouncilQuestionSync,
      setQueuedMessages,
      setShowModelPicker,
      setShowSlashMenuSync,
      setSlashSearchQuery,
    };
    submitComposer(ctx);
  }, [
    agent,
    clearLiveTurnUi,
    handleCommand,
    processMessage,
    pushToast,
    replacePasteBlocks,
    scrollToBottom,
    scrollToBottomForced,
    pendingCouncilQuestion?.questionId,
    pendingCouncilQuestion,
    setShowSlashMenuSync,
    setPendingCouncilQuestionSync,
    setCouncilCardStateSync,
    setShowModelPicker,
    setModelPickerIndex,
    setModel,
  ]);
  return { handlePaste, handleSubmit };
}
