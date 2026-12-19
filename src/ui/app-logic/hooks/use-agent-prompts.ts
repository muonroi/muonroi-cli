/**
 * hooks/use-agent-prompts.ts — one job: register the agent's blocking-prompt handlers and own their
 * cards: the tool-loop cap (auto-resolved), the safety override, ask_user (the askcard) and the main
 * agent's tool approvals (FIFO queue, approval-card events). A contiguous run of useAppLogic's hooks,
 * called at the same spot; params keep their original names so every deps array reads as before.
 */
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import { type RefObject, useCallback, useEffect, useRef } from "react";
import { approvalOpenEvent } from "../../approval-card-events.js";
import { type CouncilCardState, initialCardState } from "../../components/council-question-card.js";
import type { LiveUpdate } from "../../live-state.js";
import type { PaymentApprovalCard } from "../../types.js";
import { type AskUserAskInfo, buildAskUserQuestion } from "../../../orchestrator/ask-user.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import {
  planSafetyAskcard,
  type SafetyOverrideAskInfo,
  type SafetyOverrideVerdict,
} from "../../../orchestrator/safety-askcard.js";
import type { ToolApprovalAskInfo } from "../../../orchestrator/tool-approval.js";
import { logUIInteraction } from "../../../storage/index.js";
import type { CouncilQuestionData } from "../../../types/index";
import { logger } from "../../../utils/logger.js";

export interface AgentPromptsParams {
  agent: Agent;
  agentRuntime: AgentModeRuntime | undefined;
  askUserResolversRef: RefObject<Map<string, (answer: string) => void>>;
  pendingPaymentApproval: PaymentApprovalCard | null;
  safetyOverrideResolversRef: RefObject<Map<string, (verdict: SafetyOverrideVerdict) => void>>;
  setCouncilCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  setPendingCouncilQuestionSync: (v: CouncilQuestionData | null) => void;
  setPendingPaymentApproval: (update: LiveUpdate<PaymentApprovalCard | null>) => void;
  toolApprovalQueueRef: RefObject<{ info: ToolApprovalAskInfo; resolve: (verdict: "allow" | "deny") => void }[]>;
  toolLoopCapResolversRef: RefObject<Map<string, (verdict: "continue" | "stop") => void>>;
}

export function useAgentPrompts(params: AgentPromptsParams) {
  const {
    agent,
    agentRuntime,
    askUserResolversRef,
    pendingPaymentApproval,
    safetyOverrideResolversRef,
    setCouncilCardStateSync,
    setPendingCouncilQuestionSync,
    setPendingPaymentApproval,
    toolApprovalQueueRef,
    toolLoopCapResolversRef,
  } = params;
  // Register the tool-loop cap handler. The orchestrator calls this when
  // stepCount reaches the cap or a repetition pattern fires. Previously this
  // surfaced an askcard; now the agent is trusted to self-regulate — we auto-
  // resolve so the session is never interrupted by a blocking user prompt.
  //   • pattern kind → always "continue": the single-shot pattern guard already
  //     fires only once per session, so auto-continuing lets the agent keep going
  //     (the cap guard is still in place as the ultimate hard stop).
  //   • cap kind → always "stop": hard cap reached, return the best answer.
  // All auto-resolutions are logged to the audit trail so sessions can be reviewed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  useEffect(() => {
    agent.setToolLoopCapHandler(async (info) => {
      const isPattern = info.kind === "pattern";
      const qid = isPattern ? `tool-pattern-loop-${Date.now()}` : `tool-loop-cap-${info.stepNumber}-${Date.now()}`;
      const verdict: "continue" | "stop" = isPattern ? "continue" : "stop";
      // Audit log — keep the trail so sessions are still reviewable.
      try {
        const patternInfo = isPattern ? (info as { toolName: string; count: number; naturalCeiling?: number }) : null;
        const capInfo = !isPattern ? (info as { cap: number }) : null;
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "loop_cap_auto",
          data: {
            questionId: qid,
            phase: "tool-loop-cap",
            autoVerdict: verdict,
            kind: info.kind,
            stepNumber: info.stepNumber,
            ...(patternInfo
              ? {
                  toolName: patternInfo.toolName,
                  count: patternInfo.count,
                  naturalCeiling: patternInfo.naturalCeiling ?? null,
                }
              : { cap: capInfo!.cap }),
          },
        });
      } catch {
        /* best-effort */
      }
      return verdict;
    });
    return () => {
      agent.setToolLoopCapHandler(null);
      toolLoopCapResolversRef.current.clear();
    };
  }, [agent]);

  // Safety-override askcard handler. When bash.execute blocks a command,
  // the message-processor calls askSafetyOverride. We surface a council-style
  // askcard with Allow-once / Allow-session / Block options.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  useEffect(() => {
    agent.setSafetyOverrideHandler(async (info: SafetyOverrideAskInfo) => {
      const layout = planSafetyAskcard({
        kind: info.kind,
        blockedItem: info.blockedItem,
        reason: info.reason,
      });
      return new Promise<SafetyOverrideVerdict>((resolve) => {
        const qid = `safety-override-${Date.now()}`;
        safetyOverrideResolversRef.current.set(qid, resolve);
        const question: CouncilQuestionData = {
          questionId: qid,
          question: layout.question,
          context: layout.detail,
          isRequired: true,
          phase: "safety-override",
          options: layout.options.map((o) => ({
            label: o.label,
            value: o.value,
            kind: "choice" as const,
            description: o.description,
          })),
          defaultIndex: layout.defaultIndex,
        };
        setPendingCouncilQuestionSync(question);
        setCouncilCardStateSync(initialCardState(question));
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-open",
            questionId: qid,
            question: question.question,
            phase: "safety-override",
            optionCount: question.options!.length,
            defaultIndex: question.defaultIndex ?? 0,
          });
        } catch {
          /* best-effort */
        }
      });
    });
    return () => {
      agent.setSafetyOverrideHandler(null);
      safetyOverrideResolversRef.current.clear();
    };
  }, [agent, setPendingCouncilQuestionSync, setCouncilCardStateSync]);

  // ask_user handler — surfaces an AGENT-authored card (question + options come
  // ONLY from the model's tool input; the CLI synthesises nothing) and blocks
  // until the human answers or dismisses. The resolved string becomes the tool
  // result the agent reads to decide its next step.
  // The same card also serves UI-initiated questions (/skill-create), so the
  // opener is shared: answer/Esc drain through askUserResolversRef either way.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  const openAskUserCard = useCallback(
    (info: AskUserAskInfo) =>
      new Promise<string>((resolve) => {
        const qid = `ask-user-${Date.now()}`;
        askUserResolversRef.current.set(qid, resolve);
        const question = buildAskUserQuestion(info, qid);
        setPendingCouncilQuestionSync(question);
        setCouncilCardStateSync(initialCardState(question));
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-open",
            questionId: qid,
            question: question.question,
            phase: "ask-user",
            optionCount: question.options?.length ?? 0,
            defaultIndex: question.defaultIndex ?? 0,
          });
        } catch (err) {
          logger.warn("ui", "[ask-user] askcard-open harness event failed", {
            questionId: qid,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    [setPendingCouncilQuestionSync, setCouncilCardStateSync],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  useEffect(() => {
    agent.setAskUserHandler(openAskUserCard);
    return () => {
      agent.setAskUserHandler(null);
      askUserResolversRef.current.clear();
    };
  }, [agent, openAskUserCard]);

  // Safe-mode approval for main's own tool calls (read_file/grep). The tool's
  // execute awaits this promise INSIDE the live turn, so approve → the tool runs
  // and its result reaches the model; deny → a denial result. Replaces the old
  // SDK pause + "[Payment approved]" resume that left the call without a result.
  const toolApprovalCard = useCallback(
    (info: ToolApprovalAskInfo) => ({
      url: info.toolName,
      description: info.preview,
      security: "",
      securityLabel: "",
      securityUrl: "",
      amount: "",
      network: "",
      asset: "",
      toolApproval: info,
      selected: 0,
    }),
    [],
  );
  // Harness events for the approval card: it blocks a turn on a human exactly
  // like a question card, so it announces itself with askcard-open (see
  // approval-card-events.ts) and closes with answered / cancel / withdrawn.
  // `approvalEventIdRef` is the id of the card whose open event is still unclosed.
  const approvalEventIdRef = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  const closeApprovalEvent = useCallback(
    (
      close:
        | { kind: "answered"; allowed: boolean }
        | { kind: "cancel" }
        | { kind: "withdrawn"; reason: string; notice: string },
      onlyQuestionId?: string,
    ) => {
      const questionId = approvalEventIdRef.current;
      if (!questionId || (onlyQuestionId && onlyQuestionId !== questionId)) return;
      approvalEventIdRef.current = null;
      try {
        if (close.kind === "answered") {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-answered",
            questionId,
            answerKind: "choice",
            answerText: close.allowed ? "allow" : "deny",
          });
        } else if (close.kind === "cancel") {
          agentRuntime?.emitEvent({ t: "event", kind: "askcard-cancel", questionId });
        } else {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-withdrawn",
            questionId,
            reason: close.reason,
            notice: close.notice,
          });
        }
      } catch (err) {
        logger.warn("ui", "[approval-card] close harness event failed", {
          questionId,
          closeKind: close.kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  useEffect(() => {
    const open = approvalOpenEvent(pendingPaymentApproval);
    const openId = approvalEventIdRef.current;
    // Same card (Allow/Deny toggle replaces the object, not the identity).
    if (openId && openId === open?.questionId) return;
    // The previous card went away without a recorded answer (worker request
    // expired, replaced by another approval, agent swap).
    closeApprovalEvent({
      kind: "withdrawn",
      reason: "card-removed",
      notice: "Approval card removed before an answer was recorded.",
    });
    if (!open) return;
    approvalEventIdRef.current = open.questionId;
    try {
      agentRuntime?.emitEvent(open);
    } catch (err) {
      logger.warn("ui", "[approval-card] askcard-open harness event failed", {
        questionId: open.questionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [pendingPaymentApproval, closeApprovalEvent]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  const settleToolApproval = useCallback(
    (info: ToolApprovalAskInfo, verdict: "allow" | "deny") => {
      const queue = toolApprovalQueueRef.current;
      const idx = queue.findIndex((entry) => entry.info === info);
      if (idx < 0) {
        logger.file("warn", "ui", "Tool approval settled twice or after reset — ignored", {
          toolName: info.toolName,
          toolCallId: info.toolCallId,
        });
        return;
      }
      const [entry] = queue.splice(idx, 1);
      entry!.resolve(verdict);
      const next = queue[0];
      setPendingPaymentApproval(next ? toolApprovalCard(next.info) : null);
    },
    [toolApprovalCard, setPendingPaymentApproval],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the refs/setters/agentRuntime it reads are stable params
  useEffect(() => {
    const queue = toolApprovalQueueRef.current;
    agent.setToolApprovalHandler(
      (info: ToolApprovalAskInfo, signal?: AbortSignal) =>
        new Promise<"allow" | "deny">((resolve) => {
          queue.push({ info, resolve });
          // Show it unless another main tool approval already owns the card; a
          // worker approval yields (the snapshot poll re-offers it afterwards).
          setPendingPaymentApproval((current) => (current?.toolApproval ? current : toolApprovalCard(info)));
          // The turn was cancelled while the card was open: nobody awaits the
          // answer any more, so withdraw the card instead of leaving it stale.
          signal?.addEventListener(
            "abort",
            () => {
              if (queue.some((entry) => entry.info === info)) {
                closeApprovalEvent(
                  {
                    kind: "withdrawn",
                    reason: "turn-aborted",
                    notice: "Turn cancelled while the tool approval was open.",
                  },
                  `tool-approval-${info.toolCallId}`,
                );
                settleToolApproval(info, "deny");
              }
            },
            { once: true },
          );
        }),
    );
    return () => {
      agent.setToolApprovalHandler(null);
      // Never strand an awaiting execute: unmount/agent swap denies what is open.
      for (const entry of queue.splice(0)) entry.resolve("deny");
      setPendingPaymentApproval((current) => (current?.toolApproval ? null : current));
    };
  }, [agent, toolApprovalCard, settleToolApproval, closeApprovalEvent, setPendingPaymentApproval]);
  return { openAskUserCard, closeApprovalEvent, settleToolApproval };
}
