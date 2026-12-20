/**
 * hooks/use-composer-state.ts — one job: own the composer-side state: the API-key modal flags, the slash
 * menu (with its synchronous ref + debug tap), /btw, paste blocks, the active plan and its answers, the
 * copy flash, expanded messages, the active sub-agent, and the input / history refs.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { BtwState } from "../../components/btw-overlay.js";
import type { PasteBlock } from "../../types.js";
import type { Plan, SubagentStatus } from "../../../types/index";
import { useLiveState } from "../../live-state.js";
import { initialPlanQuestionsState, type PlanQuestionsState } from "../../plan";
import type { TextareaRenderable } from "@opentui/core";

export function useComposerState() {
  // Boot straight to chat: no forced API-key modal on start. Auth is on-demand
  // via the provider picker (opens on a no-auth send, or via /providers).
  const [showApiKeyModal, setShowApiKeyModal] = useState(false);
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  // Ref stays current synchronously so keyboard-burst handlers read the right value
  const showSlashMenuRef = useRef(false);
  const setShowSlashMenuSync = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setShowSlashMenu((prev) => {
      const next = typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v;
      showSlashMenuRef.current = next;
      return next;
    });
  }, []);
  // Diagnostic tap (MUONROI_DEBUG_TAB=1): log every showSlashMenu state
  // transition so live runs can see if Tab autocomplete's close actually
  // commits, or if a subsequent effect re-opens the menu.
  useEffect(() => {
    if (process.env.MUONROI_DEBUG_TAB === "1") {
      process.stderr.write(
        `[tab-debug] showSlashMenu-state-change: ${JSON.stringify({
          showSlashMenu,
          ref: showSlashMenuRef.current,
          plainText: inputRef.current?.plainText ?? null,
        })}\n`,
      );
    }
  }, [showSlashMenu]);
  const [slashMenuIndex, setSlashMenuIndex] = useState(0);
  const [slashSearchQuery, setSlashSearchQuery] = useState("");
  const [btwState, setBtwState] = useState<BtwState | null>(null);
  const btwAbortRef = useRef<AbortController | null>(null);
  const btwStateRef = useRef<BtwState | null>(null);
  const [pasteBlocks, setPasteBlocks] = useState<PasteBlock[]>([]);
  const [activePlan, setActivePlan] = useState<Plan | null>(null);
  /** Incremented on each successful TUI copy; drives a brief "Copied" banner. */
  const [copyFlashId, setCopyFlashId] = useState(0);
  const [expandedMessages, setExpandedMessages] = useState<Set<number>>(() => new Set());
  const [activeSubagent, setActiveSubagent] = useState<SubagentStatus | null>(null);
  // Live: handleKey and submitPlanAnswers read pqsRef. A single-question plan
  // sets the answer and submits in the SAME handler call, so a closure read
  // submitted the plan without the answer just picked; a Tab/Down+Enter burst
  // acted on the previous tab/row (see live-state.ts).
  const [pqs, setPqs, pqsRef] = useLiveState<PlanQuestionsState>(initialPlanQuestionsState());
  const pasteCounterRef = useRef(0);
  const pasteBlocksRef = useRef<PasteBlock[]>([]);
  const apiKeyInputRef = useRef<TextareaRenderable>(null);
  const inputRef = useRef<TextareaRenderable>(null);
  // Per-session input history: ArrowUp recalls earlier submitted prompts when
  // the prompt buffer is empty. Lives only in component state, so each session
  // (process) starts with a clean slate — no rác history bleeding between sessions.
  const inputHistoryRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number>(-1);
  const historyDraftRef = useRef<string>("");
  return {
    showApiKeyModal,
    setShowApiKeyModal,
    apiKeyError,
    setApiKeyError,
    showSlashMenu,
    showSlashMenuRef,
    setShowSlashMenuSync,
    slashMenuIndex,
    setSlashMenuIndex,
    slashSearchQuery,
    setSlashSearchQuery,
    btwState,
    setBtwState,
    btwAbortRef,
    btwStateRef,
    pasteBlocks,
    setPasteBlocks,
    activePlan,
    setActivePlan,
    copyFlashId,
    setCopyFlashId,
    expandedMessages,
    setExpandedMessages,
    activeSubagent,
    setActiveSubagent,
    pqs,
    setPqs,
    pqsRef,
    pasteCounterRef,
    pasteBlocksRef,
    apiKeyInputRef,
    inputRef,
    inputHistoryRef,
    historyIndexRef,
    historyDraftRef,
  };
}
