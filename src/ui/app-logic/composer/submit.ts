/**
 * composer/submit.ts — one job: submit the composer: record history, queue while a turn runs, route
 * answers to a pending question card, dispatch slash commands, expand paste blocks, file mentions and images,
 * and start the turn.
 */
import type { TextareaRenderable } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { buildAskcardAnswerEntry } from "../../askcard-transcript.js";
import type { CouncilCardState } from "../../components/council-question-card.js";
import type { ToastLevel } from "../../components/Toast.js";
import type { ActiveTurnState, FileMentionBlock, PasteBlock, QueuedMessage } from "../../types.js";
import { getFileMentionToken, getPasteBlockToken } from "../../utils/composer-tokens.js";
import { buildAssistantEntry } from "../../utils/format.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { getActiveCouncilRun, pushCouncilSteer } from "../../../state/council-steer.js";
import { statusBarStore } from "../../../state/status-bar-store.js";
import { logUIInteraction } from "../../../storage/index.js";
import type { ChatEntry, CouncilQuestionData } from "../../../types/index";
import { processAtMentions } from "../../../utils/at-mentions.js";
import { logger } from "../../../utils/logger.js";

export interface SubmitCtx {
  activeRunIdRef: RefObject<number>;
  activeTurnRef: RefObject<ActiveTurnState | null>;
  agent: Agent;
  clearLiveTurnUi: () => void;
  councilSteerModeRef: RefObject<boolean>;
  fileMentionBlocksRef: RefObject<FileMentionBlock[]>;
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
  pendingCouncilQuestion: CouncilQuestionData | null;
  processMessage: (
    text: string,
    displayText?: string,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  pushToast: (level: ToastLevel, text: string) => void;
  queuedMessagesRef: RefObject<QueuedMessage[]>;
  replacePasteBlocks: (next: PasteBlock[]) => void;
  scrollToBottom: () => void;
  scrollToBottomForced: () => void;
  setCouncilCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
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

export function submitComposer(ctx: SubmitCtx): void {
  const {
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
  } = ctx;
  const raw = inputRef.current?.plainText || "";
  if (raw.trim()) {
    const hist = inputHistoryRef.current;
    const last = hist[hist.length - 1];
    if (raw !== last) hist.push(raw);
    // Keep history bounded — 200 most recent entries is plenty for one session.
    if (hist.length > 200) hist.splice(0, hist.length - 200);
  }
  historyIndexRef.current = -1;
  historyDraftRef.current = "";
  if (!raw.trim() && pasteBlocksRef.current.length === 0) {
    if (queuedMessagesRef.current.length > 0 && isProcessingRef.current) {
      interruptedRunIdRef.current = activeRunIdRef.current;
      const activeAgent = activeTurnRef.current?.agent ?? agent;
      activeTurnRef.current = null;
      clearLiveTurnUi();
      activeAgent.abort();
    }
    return;
  }
  // No provider configured yet: open the picker so the user can sign in
  // (OAuth) or add a key. Keep the composer text so the same message can be
  // resent as soon as a provider is connected.
  if (!hasApiKeyRef.current) {
    setShowModelPicker(true);
    setModelPickerIndex(0);
    return;
  }
  inputRef.current?.clear();
  let message = raw;
  const blocks = [...pasteBlocksRef.current];
  replacePasteBlocks([]);

  const imageBlocks = blocks.filter((b) => b.isImage);
  const textBlocks = blocks.filter((b) => !b.isImage);
  for (const block of textBlocks) {
    message = message.replace(getPasteBlockToken(block), block.content);
  }

  // Load images into base64 for multimodal messages
  const images: Array<{ path: string; mediaType: string; base64: string }> = [];
  for (const block of imageBlocks) {
    // Clipboard image (Alt+V): already has base64 data
    if (block.clipboardBase64) {
      message = message.replace(getPasteBlockToken(block), "[clipboard image]");
      images.push({
        path: "clipboard",
        mediaType: block.clipboardMediaType ?? "image/png",
        base64: block.clipboardBase64,
      });
      continue;
    }
    // File path image: read from disk
    const filePath = block.content.trim();
    message = message.replace(getPasteBlockToken(block), `[image: ${filePath}]`);
    try {
      const fs = require("node:fs");
      const path = require("node:path");
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(agent.getCwd(), filePath);
      const buf = fs.readFileSync(resolved);
      const ext = path.extname(resolved).toLowerCase().replace(".", "");
      const mimeMap: Record<string, string> = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        svg: "image/svg+xml",
        bmp: "image/bmp",
        ico: "image/x-icon",
        tif: "image/tiff",
        tiff: "image/tiff",
      };
      images.push({ path: resolved, mediaType: mimeMap[ext] ?? "image/png", base64: buf.toString("base64") });
    } catch {
      // File unreadable — keep path as text fallback
    }
  }

  const displayText = raw.trim();
  const fileBlocks = [...fileMentionBlocksRef.current];
  fileMentionBlocksRef.current = [];
  for (const block of fileBlocks) {
    message = message.replace(getFileMentionToken(block), `@${block.path}`);
  }
  if (!message.trim()) return;
  // Council question response — route answer back to council generator.
  // The card now owns keyboard input; this branch survives only for the
  // legacy code path where the user typed an answer in the main prompt
  // before the card was wired up.
  if (pendingCouncilQuestion) {
    const qid = pendingCouncilQuestion.questionId;
    setPendingCouncilQuestionSync(null);
    setCouncilCardStateSync(null);
    const freetextResult = agent.respondToCouncilQuestion(qid, message.trim(), pendingCouncilQuestion.question);
    if (freetextResult?.stale) {
      // Same race as the card-driven answer path: the question was already
      // withdrawn before this legacy free-text answer reached the backend.
      // Never apply it silently — tell the user and record it distinctly.
      pushToast("warn", "This question was already withdrawn — your answer was not applied.");
      logUIInteraction(agent.getSessionId() ?? undefined, {
        subtype: "askcard_answered_stale",
        data: {
          questionId: qid,
          answerKind: "freetext",
          answerText: message.trim(),
          reason: freetextResult.staleReason,
        },
      });
      return;
    }
    // U1 — same paired question+answer record as the card-driven answer
    // path above (this is the legacy fallback where the user typed the
    // answer into the main composer instead of the card).
    setMessages((prev) => [
      ...prev,
      buildAskcardAnswerEntry(pendingCouncilQuestion, { kind: "freetext", text: message.trim() }, {}),
    ]);
    return;
  }
  // S5 — steer mode (ctrl+s). While a debate is live, what the user types goes
  // to the leader's NEXT round directive instead of the message queue. Checked
  // before handleCommand so a steering instruction that happens to start with
  // "/" is not eaten as a slash command.
  if (councilSteerModeRef.current) {
    const target = getActiveCouncilRun();
    const queued = pushCouncilSteer(target, message.trim());
    setCouncilSteerMode(false);
    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(
        queued
          ? `→ Steering queued for the council: "${message.trim()}"\n   It applies at the next round boundary — the turn in flight is never cut short.`
          : // Say WHY nothing happened. A steer that silently evaporates is the
            // worst outcome: the user believes the debate changed direction.
            "Steering not queued — no debate is currently accepting instructions.",
      ),
    ]);
    setTimeout(scrollToBottom, 10);
    return;
  }
  if (handleCommand(message)) {
    setShowSlashMenuSync(false);
    setSlashSearchQuery("");
    return;
  }
  const { enhancedMessage } = processAtMentions(message.trim(), agent.getCwd());
  if (isProcessingRef.current) {
    queuedMessagesRef.current.push({ text: enhancedMessage, displayText });
    setQueuedMessages(queuedMessagesRef.current.map((msg) => msg.displayText));
    setTimeout(scrollToBottom, 10);
    return;
  }
  // Sync the displayed model (from status bar / router upgrade) to the agent
  // so the next turn starts from the correct base model. This covers both
  // routing upgrades (e.g. flash→pro) and downgrades (e.g. pro→flash).
  const displayedModel = modelRef.current;
  if (displayedModel && displayedModel !== agent.getModel()) {
    // The displayed model can have been disabled since it was shown: keep the agent's model and say so,
    // instead of throwing out of the submit handler (OpenTUI swallows it and the prompt is lost).
    try {
      agent.setModel(displayedModel);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("ui", `[submit] keeping ${agent.getModel()}: switching to ${displayedModel} failed: ${message}`);
      pushToast("error", `Kept ${agent.getModel()}: ${message}`);
    }
    setModel(agent.getModel());
    statusBarStore.setState({ model: agent.getModel() });
  }
  // Submitting a fresh prompt is an explicit "engage the live tail" action —
  // re-pin even if the user had scrolled up to read history (scroll-lock).
  scrollToBottomForced();
  processMessage(enhancedMessage, displayText, images.length > 0 ? images : undefined);
}
