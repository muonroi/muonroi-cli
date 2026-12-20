/**
 * hooks/use-toasts.ts — one job: own the toast surface (active toast, pushToast) and the harness
 * event tap that feeds it (agentRuntime.emitEvent tee, or the fallback global stub), plus the retry
 * reporter and the per-session EE-toast debounce. A contiguous run of useAppLogic's hooks, called at the
 * same spot; params keep their original names so every deps array reads as before.
 */
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ToastLevel } from "../../components/Toast.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { logger } from "../../../utils/logger.js";
import { formatSkippedModelPinNotice, takeSkippedModelPin } from "../../../utils/settings.js";
import { setRetryReporter } from "../../../utils/visible-retry.js";

export interface ToastsParams {
  agent: Agent;
  agentRuntime: AgentModeRuntime | undefined;
}

export function useToasts(params: ToastsParams) {
  const { agent, agentRuntime } = params;
  // ─── Phase 21 / Plan 02 — Toast subscriber ────────────────────────────────
  // Hook into the same agentRuntime.emitEvent sink used by `logEeFailure` so
  // EE diagnostics remain file-only; explicit actionable toast events stay visual.
  //
  // Implementation: monkey-patch `agentRuntime.emitEvent` once on mount to tee
  // events into a local React state setter. When agentRuntime is absent (no
  // agent-mode), we fall back to a global-bus tap so the toast still renders
  // for normal users.
  const [activeToast, setActiveToast] = useState<{
    level: ToastLevel;
    text: string;
    id: number;
  } | null>(null);
  const toastIdRef = useRef(0);
  const eeToastSeenSessionsRef = useRef<Set<string>>(new Set());
  const lastBootSessionIdRef = useRef<string | null>(null);

  // Reset the per-session EE-toast debounce when a new session boots.
  // Read sessionId via the agent (component-state `sessionId` is declared
  // later in the function body; agent.getSessionId() is stable through the
  // session lifetime so this poll is cheap).
  useEffect(() => {
    const id = setInterval(() => {
      const sid = agent.getSessionId() ?? null;
      if (sid !== lastBootSessionIdRef.current) {
        lastBootSessionIdRef.current = sid;
        eeToastSeenSessionsRef.current = new Set();
      }
    }, 1000);
    return () => clearInterval(id);
  }, [agent]);

  const pushToast = useCallback((level: ToastLevel, text: string) => {
    toastIdRef.current += 1;
    setActiveToast({ level, text, id: toastIdRef.current });
  }, []);

  // Boot notice: the session's ambient model pin (MUONROI_MODEL / project / mode / defaultModel) was
  // disabled and skipped. Taken once, so a remount does not repeat it.
  useEffect(() => {
    const pin = takeSkippedModelPin();
    if (pin) pushToast("warn", formatSkippedModelPinNotice(pin, agent.getModel()));
  }, [agent, pushToast]);

  // Keep automatic rate-limit retries in diagnostics; other retry notices use
  // the toast surface so raw stderr cannot paint over the composer.
  useEffect(() => {
    setRetryReporter((message, level, options) => {
      if (options?.kind === "rate-limit") {
        logger.warn("ui", message);
        return;
      }
      pushToast(level === "warn" ? "warn" : "info", message);
    });
    return () => setRetryReporter(null);
  }, [pushToast]);

  // Stable handler — only reads from refs, never recreated, so the patched
  // emitEvent reference below remains valid for the lifetime of the runtime.
  const handleHarnessEvent = useCallback(
    (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const e = raw as Record<string, unknown>;
      if (e.t !== "event") return;

      if (e.kind === "toast") {
        const lvl = e.level === "warn" || e.level === "error" ? (e.level as ToastLevel) : "info";
        const text = typeof e.text === "string" ? e.text : "";
        if (text) pushToast(lvl, text);
        return;
      }

      if (e.kind === "steer-inject") {
        const count = typeof e.count === "number" ? e.count : 1;
        pushToast("info", `↳ steering applied (${count} message${count === 1 ? "" : "s"})`);
        return;
      }

      if (e.kind === "ee-timeout" || e.kind === "ee-error") {
        const source = typeof e.source === "string" ? e.source : "unknown";
        const kind = e.kind === "ee-timeout" ? "timeout" : "error";
        const sessionKey = lastBootSessionIdRef.current ?? "__no_session__";
        const dedupKey = `${sessionKey}::${source}::${kind}`;
        if (!eeToastSeenSessionsRef.current.has(dedupKey)) {
          eeToastSeenSessionsRef.current.add(dedupKey);
          const text = source.startsWith("bb-retrieval")
            ? "running without BB context (EE slow or down)"
            : `EE ${kind}: ${source}`;
          logger.file("debug", "ui", text);
        }
      }
    },
    [pushToast],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); agentRuntime is a process-lifetime stable ref from globalThis
  useEffect(() => {
    // Tap point 1: patch agentRuntime.emitEvent if present.
    if (agentRuntime && typeof agentRuntime.emitEvent === "function") {
      const original = agentRuntime.emitEvent.bind(agentRuntime);
      const patched = (e: unknown) => {
        try {
          handleHarnessEvent(e);
        } catch {
          /* never let the toast subscriber break the harness pipeline */
        }
        // Forward to the original sink (sidechannel write).
        (original as (e: unknown) => void)(e);
      };
      (agentRuntime as { emitEvent: (e: unknown) => void }).emitEvent = patched;
      return () => {
        try {
          (agentRuntime as { emitEvent: (e: unknown) => void }).emitEvent = original as (e: unknown) => void;
        } catch {
          /* restoration best-effort */
        }
      };
    }
    // Tap point 2 (no agent-mode): install a fallback __muonroiAgentRuntime
    // stub so logEeFailure (src/utils/ee-logger.ts) can deliver ee-timeout /
    // ee-error events to the toast subscriber in normal interactive sessions.
    // Without this stub, EE failures only emit to stderr — the user never
    // sees a toast.
    const globals = globalThis as Record<string, unknown>;
    const existing = globals.__muonroiAgentRuntime;
    if (existing === undefined) {
      globals.__muonroiAgentRuntime = { emitEvent: handleHarnessEvent };
      return () => {
        if (
          globals.__muonroiAgentRuntime &&
          (globals.__muonroiAgentRuntime as { emitEvent?: unknown }).emitEvent === handleHarnessEvent
        ) {
          delete globals.__muonroiAgentRuntime;
        }
      };
    }
    return undefined;
  }, [handleHarnessEvent]);
  return { activeToast, setActiveToast, pushToast };
}
