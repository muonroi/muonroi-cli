/**
 * hooks/use-setup-cards.ts — one job: own the three inline setup cards — MCP needs-key (enabled server
 * missing its API key), EE connect (unconfigured Experience Engine brain) and LSP setup (first-run
 * language-server onboarding): useSetupCardsState holds their state and ref mirrors; useSetupCardsWiring
 * holds the ref-mirror effects, the bus subscriptions that open each card, and the card actions
 * (submit / activate / dismiss / confirm). Two hooks because the MCP editor state sits between the two
 * runs in hook order; each is a contiguous run called at its original spot, and params keep their
 * original names so every deps array reads as before.
 */
import type { ToastLevel } from "../../components/Toast.js";
import { type LspInstallStatus, detectProjectLanguages } from "../../../lsp/lsp-setup.js";
import type { MissingKeyServer } from "../../../mcp/key-requirements";
import type { EeConnectCardMode } from "../../modals/ee-connect-card.js";
import type { LspSetupCardMode } from "../../modals/lsp-setup-card.js";
import type { NeedsKeyCardMode } from "../../modals/mcp-needs-key-card.js";
import type { TextareaRenderable } from "@opentui/core";
import { useRef, useState, type Dispatch, type SetStateAction, useCallback, useEffect } from "react";
import { subscribeEeConnect } from "../../../ee/ee-connect-bus.js";
import { snoozeEeConnect } from "../../../ee/ee-connect.js";
import { subscribeLspSetup } from "../../../lsp/lsp-setup-bus.js";
import { snoozeLspSetup } from "../../../lsp/lsp-setup-onboarding.js";
import type { LspBuiltInServerId } from "../../../lsp/types.js";
import { subscribeNeedsKey } from "../../../mcp/needs-key-bus";
import { statusBarStore } from "../../../state/status-bar-store.js";
import { loadMcpServers, type McpServerConfig } from "../../../utils/settings";
import {
  buildEeConnectActions,
  connectHostedEE,
  connectLocalEE,
  connectSetupLocalEE,
  defaultEeConnectDeps,
} from "../../ee-connect-controller.js";
import { confirmLspSetup, defaultLspSetupConfirmDeps } from "../../lsp-setup-controller.js";
import {
  buildNeedsKeyActions,
  defaultSubmitKeyDeps,
  setMcpServerEnabled,
  submitMcpServerKey,
} from "../../needs-key-controller.js";

export function useSetupCardsState() {
  // ---- MCP needs-key inline fix card (enabled server missing its API key) ----
  // Queue of servers to fix, FIFO — one card at a time. Fed by the needs-key
  // bus (tool-engine publishes McpToolBundle.needsKey once per server/session).
  const [needsKeyQueue, setNeedsKeyQueue] = useState<MissingKeyServer[]>([]);
  const [needsKeyMode, setNeedsKeyMode] = useState<NeedsKeyCardMode>("actions");
  const [needsKeyIndex, setNeedsKeyIndex] = useState(0);
  const [needsKeyError, setNeedsKeyError] = useState<string | null>(null);
  const needsKeyInputRef = useRef<TextareaRenderable>(null);
  const needsKeyQueueRef = useRef<MissingKeyServer[]>([]);
  const needsKeyModeRef = useRef<NeedsKeyCardMode>("actions");
  const needsKeyIndexRef = useRef(0);
  // ---- EE connect card (unconfigured Experience Engine brain) ----
  // Parallel to the needs-key card but on its own bus/controller — EE
  // onboarding and MCP key-repair must not couple. Fed by ee-connect-bus
  // (boot-time nudge in index.ts, or `/ee setup`).
  const [eeConnectVisible, setEeConnectVisible] = useState(false);
  const [eeConnectMode, setEeConnectMode] = useState<EeConnectCardMode>("actions");
  const [eeConnectIndex, setEeConnectIndex] = useState(0);
  const [eeConnectError, setEeConnectError] = useState<string | null>(null);
  const eeConnectInputRef = useRef<TextareaRenderable>(null);
  const eeConnectVisibleRef = useRef(false);
  const eeConnectModeRef = useRef<EeConnectCardMode>("actions");
  const eeConnectIndexRef = useRef(0);
  // ---- LSP setup card (first-run language-server onboarding) ----
  // Parallel to the EE connect card but on its own bus/controller — LSP
  // onboarding and EE onboarding must not couple. MULTI-select: Space toggles
  // the language under the cursor, Enter installs the picked set. Fed by
  // lsp-setup-bus (boot-time nudge in index.ts, or `/lsp setup`).
  const [lspSetupVisible, setLspSetupVisible] = useState(false);
  const [lspSetupMode, setLspSetupMode] = useState<LspSetupCardMode>("pick");
  const [lspSetupCursor, setLspSetupCursor] = useState(0);
  const [lspSetupSelected, setLspSetupSelected] = useState<ReadonlySet<string>>(new Set());
  const [lspSetupDetected, setLspSetupDetected] = useState<ReadonlySet<string>>(new Set());
  const [lspSetupStatuses, setLspSetupStatuses] = useState<LspInstallStatus[]>([]);
  const lspSetupVisibleRef = useRef(false);
  const lspSetupModeRef = useRef<LspSetupCardMode>("pick");
  const lspSetupCursorRef = useRef(0);
  const lspSetupSelectedRef = useRef<ReadonlySet<string>>(new Set());
  return {
    needsKeyQueueRef,
    needsKeyQueue,
    needsKeyModeRef,
    needsKeyMode,
    needsKeyIndexRef,
    needsKeyIndex,
    setNeedsKeyQueue,
    needsKeyInputRef,
    setNeedsKeyMode,
    setNeedsKeyIndex,
    setNeedsKeyError,
    eeConnectVisibleRef,
    eeConnectVisible,
    eeConnectModeRef,
    eeConnectMode,
    eeConnectIndexRef,
    eeConnectIndex,
    setEeConnectMode,
    setEeConnectIndex,
    setEeConnectError,
    setEeConnectVisible,
    eeConnectInputRef,
    lspSetupVisibleRef,
    lspSetupVisible,
    lspSetupModeRef,
    lspSetupMode,
    lspSetupCursorRef,
    lspSetupCursor,
    lspSetupSelectedRef,
    lspSetupSelected,
    setLspSetupMode,
    setLspSetupCursor,
    setLspSetupSelected,
    setLspSetupDetected,
    setLspSetupStatuses,
    setLspSetupVisible,
    needsKeyError,
    eeConnectError,
    lspSetupDetected,
    lspSetupStatuses,
  };
}

export interface SetupCardsWiringParams
  extends Pick<
    ReturnType<typeof useSetupCardsState>,
    | "eeConnectIndex"
    | "eeConnectIndexRef"
    | "eeConnectInputRef"
    | "eeConnectMode"
    | "eeConnectModeRef"
    | "eeConnectVisible"
    | "eeConnectVisibleRef"
    | "lspSetupCursor"
    | "lspSetupCursorRef"
    | "lspSetupMode"
    | "lspSetupModeRef"
    | "lspSetupSelected"
    | "lspSetupSelectedRef"
    | "lspSetupVisible"
    | "lspSetupVisibleRef"
    | "needsKeyIndex"
    | "needsKeyIndexRef"
    | "needsKeyInputRef"
    | "needsKeyMode"
    | "needsKeyModeRef"
    | "needsKeyQueue"
    | "needsKeyQueueRef"
    | "setEeConnectError"
    | "setEeConnectIndex"
    | "setEeConnectMode"
    | "setEeConnectVisible"
    | "setLspSetupCursor"
    | "setLspSetupDetected"
    | "setLspSetupMode"
    | "setLspSetupSelected"
    | "setLspSetupStatuses"
    | "setLspSetupVisible"
    | "setNeedsKeyError"
    | "setNeedsKeyIndex"
    | "setNeedsKeyMode"
    | "setNeedsKeyQueue"
  > {
  pushToast: (level: ToastLevel, text: string) => void;
  setMcpServers: Dispatch<SetStateAction<McpServerConfig[]>>;
}

export function useSetupCardsWiring(params: SetupCardsWiringParams) {
  const {
    eeConnectIndex,
    eeConnectIndexRef,
    eeConnectInputRef,
    eeConnectMode,
    eeConnectModeRef,
    eeConnectVisible,
    eeConnectVisibleRef,
    lspSetupCursor,
    lspSetupCursorRef,
    lspSetupMode,
    lspSetupModeRef,
    lspSetupSelected,
    lspSetupSelectedRef,
    lspSetupVisible,
    lspSetupVisibleRef,
    needsKeyIndex,
    needsKeyIndexRef,
    needsKeyInputRef,
    needsKeyMode,
    needsKeyModeRef,
    needsKeyQueue,
    needsKeyQueueRef,
    pushToast,
    setEeConnectError,
    setEeConnectIndex,
    setEeConnectMode,
    setEeConnectVisible,
    setLspSetupCursor,
    setLspSetupDetected,
    setLspSetupMode,
    setLspSetupSelected,
    setLspSetupStatuses,
    setLspSetupVisible,
    setMcpServers,
    setNeedsKeyError,
    setNeedsKeyIndex,
    setNeedsKeyMode,
    setNeedsKeyQueue,
  } = params;
  // ---- MCP needs-key card wiring (state declared above with the modal refs) ----
  // biome-ignore lint/correctness/useExhaustiveDependencies: needsKeyQueueRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    needsKeyQueueRef.current = needsKeyQueue;
  }, [needsKeyQueue]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: needsKeyModeRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    needsKeyModeRef.current = needsKeyMode;
  }, [needsKeyMode]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: needsKeyIndexRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    needsKeyIndexRef.current = needsKeyIndex;
  }, [needsKeyIndex]);

  // Receive enabled-but-keyless servers from the turn pipeline (needs-key bus).
  // The bus already dedupes per server per session; the queue-level dedupe here
  // only guards against a server being re-announced while still queued.
  // biome-ignore lint/correctness/useExhaustiveDependencies: setNeedsKeyQueue is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(
    () =>
      subscribeNeedsKey((fresh) => {
        setNeedsKeyQueue((queue) => {
          const queued = new Set(queue.map((s) => s.id));
          const added = fresh.filter((s) => !queued.has(s.id));
          return added.length > 0 ? [...queue, ...added] : queue;
        });
      }),
    [],
  );

  /** Close the current card (snooze / use-builtin / after success) and advance the queue. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: needsKeyInputRef, setNeedsKeyIndex, setNeedsKeyQueue, setNeedsKeyError, setNeedsKeyMode are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const advanceNeedsKeyQueue = useCallback(() => {
    needsKeyInputRef.current?.clear();
    setNeedsKeyMode("actions");
    setNeedsKeyIndex(0);
    setNeedsKeyError(null);
    setNeedsKeyQueue((queue) => queue.slice(1));
  }, []);

  /** "Paste API key" submit: validate → store → re-enable → reconnect the pool. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: needsKeyInputRef, needsKeyQueueRef, setNeedsKeyMode, needsKeyModeRef, setNeedsKeyError are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const submitNeedsKeyKey = useCallback(() => {
    if (needsKeyModeRef.current === "validating") return; // re-entry guard (textarea onSubmit + global Enter)
    const server = needsKeyQueueRef.current[0];
    if (!server) return;
    const rawKey = needsKeyInputRef.current?.plainText ?? "";
    setNeedsKeyMode("validating");
    setNeedsKeyError(null);
    void (async () => {
      const result = await submitMcpServerKey(server, rawKey, defaultSubmitKeyDeps());
      if (result.ok) {
        setMcpServers(loadMcpServers());
        if (result.unverified) {
          // Saved despite an inconclusive online probe (offline / rate-limited) —
          // tell the user it IS stored so they don't think setup failed, but flag
          // that it wasn't verified. It will be exercised on first real use.
          pushToast("warn", `${server.label} key saved (couldn't verify online — will be used as-is).`);
        } else {
          pushToast("info", `${server.label} key stored — reconnecting.`);
        }
        advanceNeedsKeyQueue();
      } else {
        setNeedsKeyError(result.error);
        setNeedsKeyMode("input");
      }
    })();
  }, [advanceNeedsKeyQueue, pushToast, setMcpServers]);

  /** Activate the currently-selected card action. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: needsKeyIndexRef, needsKeyQueueRef, setNeedsKeyMode, needsKeyInputRef, setNeedsKeyError are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const activateNeedsKeyAction = useCallback(() => {
    const server = needsKeyQueueRef.current[0];
    if (!server) return;
    const actions = buildNeedsKeyActions(server);
    const action = actions[Math.min(needsKeyIndexRef.current, actions.length - 1)];
    if (!action) return;
    switch (action.id) {
      case "paste-key":
        needsKeyInputRef.current?.clear();
        setNeedsKeyError(null);
        setNeedsKeyMode("input");
        return;
      case "disable":
        setMcpServerEnabled(server.id, false);
        setMcpServers(loadMcpServers());
        pushToast("info", `${server.label} disabled — re-enable any time via /mcp.`);
        advanceNeedsKeyQueue();
        return;
      case "use-builtin":
      case "snooze":
        advanceNeedsKeyQueue();
        return;
    }
  }, [advanceNeedsKeyQueue, pushToast, setMcpServers]);

  // ---- EE connect card wiring (state declared above with the modal refs) ----
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectVisibleRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    eeConnectVisibleRef.current = eeConnectVisible;
  }, [eeConnectVisible]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectModeRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    eeConnectModeRef.current = eeConnectMode;
  }, [eeConnectMode]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectIndexRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    eeConnectIndexRef.current = eeConnectIndex;
  }, [eeConnectIndex]);

  // Receive the "offer to connect the brain" signal (boot nudge or /ee setup).
  // The bus dedupes per session and buffers pre-mount publishes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: setEeConnectError, setEeConnectMode, setEeConnectIndex, setEeConnectVisible are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(
    () =>
      subscribeEeConnect(() => {
        setEeConnectMode("actions");
        setEeConnectIndex(0);
        setEeConnectError(null);
        setEeConnectVisible(true);
      }),
    [],
  );

  /** Close the connect card. `snooze` = the user declined (esc / Not now). */
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectInputRef, setEeConnectIndex, setEeConnectVisible, setEeConnectError, setEeConnectMode are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const dismissEeConnectCard = useCallback((snooze: boolean) => {
    eeConnectInputRef.current?.clear();
    setEeConnectMode("actions");
    setEeConnectIndex(0);
    setEeConnectError(null);
    setEeConnectVisible(false);
    if (snooze) {
      try {
        snoozeEeConnect();
      } catch {
        // Settings write failure must not break dismissal.
      }
    }
  }, []);

  /** "Connect hosted" submit: probe with token → write config → reload cache. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectInputRef, setEeConnectError, eeConnectModeRef, setEeConnectMode are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const submitEeConnectToken = useCallback(() => {
    if (eeConnectModeRef.current === "validating") return; // re-entry guard (textarea onSubmit + global Enter)
    const rawToken = eeConnectInputRef.current?.plainText ?? "";
    setEeConnectMode("validating");
    setEeConnectError(null);
    void (async () => {
      const result = await connectHostedEE(rawToken, defaultEeConnectDeps());
      if (result.ok) {
        statusBarStore.setState({ ee_status: "ok" });
        pushToast("info", "Experience Engine connected — recall is live for this session.");
        dismissEeConnectCard(false);
      } else {
        setEeConnectError(result.error);
        setEeConnectMode("input");
      }
    })();
  }, [dismissEeConnectCard, pushToast]);

  /** Activate the currently-selected connect-card action. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: eeConnectIndexRef, setEeConnectError, eeConnectInputRef, setEeConnectMode are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const activateEeConnectAction = useCallback(() => {
    const actions = buildEeConnectActions();
    const action = actions[Math.min(eeConnectIndexRef.current, actions.length - 1)];
    if (!action) return;
    switch (action.id) {
      case "hosted":
        eeConnectInputRef.current?.clear();
        setEeConnectError(null);
        setEeConnectMode("input");
        return;
      case "local":
        setEeConnectMode("validating");
        setEeConnectError(null);
        void (async () => {
          const result = await connectLocalEE(defaultEeConnectDeps());
          if (result.ok) {
            statusBarStore.setState({ ee_status: "ok" });
            pushToast("info", "Local Experience Engine connected — recall is live for this session.");
            dismissEeConnectCard(false);
          } else {
            // Short hint ("start the local brain, or use hosted") back on the action list.
            setEeConnectError(result.error);
            setEeConnectMode("actions");
          }
        })();
        return;
      case "how":
        setEeConnectError(null);
        setEeConnectMode("how");
        return;
      case "not-now":
        dismissEeConnectCard(true);
        return;
      case "setup-local":
        setEeConnectMode("validating");
        setEeConnectError(null);
        void (async () => {
          const result = await connectSetupLocalEE(defaultEeConnectDeps());
          if (result.ok) {
            statusBarStore.setState({ ee_status: "ok" });
            pushToast("info", "Local Experience Engine connected — recall is live for this session.");
            dismissEeConnectCard(false);
          } else {
            setEeConnectError(result.error);
            setEeConnectMode("actions");
          }
        })();
        return;
    }
  }, [dismissEeConnectCard, pushToast]);

  // ---- LSP setup card wiring (state declared above with the modal refs) ----
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupVisibleRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    lspSetupVisibleRef.current = lspSetupVisible;
  }, [lspSetupVisible]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupModeRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    lspSetupModeRef.current = lspSetupMode;
  }, [lspSetupMode]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupCursorRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    lspSetupCursorRef.current = lspSetupCursor;
  }, [lspSetupCursor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupSelectedRef is a stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(() => {
    lspSetupSelectedRef.current = lspSetupSelected;
  }, [lspSetupSelected]);

  // Receive the "offer LSP language setup" signal (boot nudge or /lsp setup).
  // The bus dedupes per session and buffers pre-mount publishes. Detected
  // project languages are pre-selected as a nicety — the scan runs async and
  // merges in only while the card is still in pick mode.
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupCursorRef, lspSetupModeRef, setLspSetupMode, setLspSetupVisible, setLspSetupStatuses, setLspSetupDetected, setLspSetupSelected, setLspSetupCursor, lspSetupSelectedRef are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  useEffect(
    () =>
      subscribeLspSetup(() => {
        // Write the refs synchronously too (not just via the mirror effects):
        // an immediate keypress after the card opens must see a fresh cursor(0)
        // / mode / selection, not the deferred-committed values from a prior
        // open of the same session.
        lspSetupModeRef.current = "pick";
        lspSetupCursorRef.current = 0;
        lspSetupSelectedRef.current = new Set();
        setLspSetupMode("pick");
        setLspSetupCursor(0);
        setLspSetupSelected(new Set());
        setLspSetupDetected(new Set());
        setLspSetupStatuses([]);
        setLspSetupVisible(true);
        void detectProjectLanguages(process.cwd())
          .then((ids) => {
            if (ids.length === 0 || lspSetupModeRef.current !== "pick") return;
            setLspSetupDetected(new Set(ids));
            setLspSetupSelected((prev) => {
              const next = new Set(prev);
              for (const id of ids) next.add(id);
              lspSetupSelectedRef.current = next;
              return next;
            });
          })
          .catch(() => {});
      }),
    [],
  );

  /** Close the setup card. `snooze` = the user declined (esc / not now). */
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupCursorRef, lspSetupSelectedRef, setLspSetupStatuses, setLspSetupSelected, setLspSetupVisible, setLspSetupMode, lspSetupModeRef, setLspSetupCursor are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const dismissLspSetupCard = useCallback((snooze: boolean) => {
    lspSetupModeRef.current = "pick";
    lspSetupCursorRef.current = 0;
    lspSetupSelectedRef.current = new Set();
    setLspSetupMode("pick");
    setLspSetupCursor(0);
    setLspSetupSelected(new Set());
    setLspSetupStatuses([]);
    setLspSetupVisible(false);
    if (snooze) {
      try {
        snoozeLspSetup();
      } catch {
        // Settings write failure must not break dismissal.
      }
    }
  }, []);

  /** Enter on the picker: install the picked set, then show per-language results. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspSetupModeRef, lspSetupSelectedRef, setLspSetupStatuses, setLspSetupMode are stable setter/ref/callback from useSetupCardsState (passed as params); deps kept byte-identical (hook-contract test)
  const confirmLspSetupSelection = useCallback(() => {
    if (lspSetupModeRef.current !== "pick") return; // re-entry guard
    const ids = [...lspSetupSelectedRef.current] as LspBuiltInServerId[];
    lspSetupModeRef.current = "installing"; // arm the guard synchronously (double-Enter safe)
    setLspSetupMode("installing");
    void (async () => {
      const statuses = await confirmLspSetup(ids, defaultLspSetupConfirmDeps());
      if (statuses.length === 0) {
        pushToast("info", "LSP setup saved — no languages selected. Re-run any time via /lsp setup.");
        dismissLspSetupCard(false);
        return;
      }
      setLspSetupStatuses(statuses);
      setLspSetupMode("result");
    })();
  }, [dismissLspSetupCard, pushToast]);
  return {
    activateEeConnectAction,
    activateNeedsKeyAction,
    advanceNeedsKeyQueue,
    confirmLspSetupSelection,
    dismissEeConnectCard,
    dismissLspSetupCard,
    submitEeConnectToken,
    submitNeedsKeyKey,
  };
}
