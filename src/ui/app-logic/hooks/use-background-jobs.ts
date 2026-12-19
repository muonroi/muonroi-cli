/**
 * hooks/use-background-jobs.ts — one job: own the background-job view state for the Agents rail and the
 * /jobs modal: the orchestrator's polled job snapshot (and the worker-approval card it surfaces), the
 * derived activity rows, and the /jobs modal's open/index/expanded state. A contiguous run of
 * useAppLogic's hooks, called at the same spot; params keep their original names so every deps array
 * reads as before.
 */
import type { Agent } from "../../../orchestrator/orchestrator";
import type { ChatEntry, ToolCall } from "../../../types/index";
import { type BackgroundJobSnapshot, EMPTY_BACKGROUND_SNAPSHOT } from "../../../utils/background-jobs.js";
import { logger } from "../../../utils/logger.js";
import type { LiveUpdate } from "../../live-state.js";
import type { PaymentApprovalCard } from "../../types.js";
import { collectAgentActivities, orderForJobsView } from "../../utils/agent-activities.js";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface BackgroundJobsParams {
  activeToolCalls: ToolCall[];
  agent: Agent;
  messages: ChatEntry[];
  setPendingPaymentApproval: (update: LiveUpdate<PaymentApprovalCard | null>) => void;
  workerApprovalDecisionsRef: RefObject<Set<string>>;
}

export function useBackgroundJobs(params: BackgroundJobsParams) {
  const { activeToolCalls, agent, messages, setPendingPaymentApproval, workerApprovalDecisionsRef } = params;
  // ── Sub-agents & background jobs (Agents rail + /jobs) ────────────────────
  // A background job's tool result only says it STARTED; its real state comes
  // from the orchestrator's live snapshot, polled with the notification tick.
  const [backgroundSnapshot, setBackgroundSnapshot] = useState<BackgroundJobSnapshot>(EMPTY_BACKGROUND_SNAPSHOT);
  const backgroundSnapshotKeyRef = useRef("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: workerApprovalDecisionsRef is a stable setter/ref/callback from useAppLogic's useRef (passed as a param); deps kept byte-identical (hook-contract test)
  const refreshBackgroundSnapshot = useCallback(() => {
    void agent
      .getBackgroundJobSnapshot()
      .then((snap) => {
        // Human approvals must progress even while main is awaiting a worker.
        // Snapshot polling is independent of model notification consumption.
        setPendingPaymentApproval((current) => {
          if (current && !current.workerApproval) return current;
          const pending = snap.workerApprovals ?? [];
          if (current?.workerApproval && pending.some((r) => r.id === current.workerApproval!.id)) return current;
          const request = pending.find((r) => !workerApprovalDecisionsRef.current.has(r.id));
          return request
            ? {
                url: `${request.jobId}: ${request.toolName}`,
                description: `${request.preview}\ncall=${request.toolCallId}\nsha256=${request.inputDigest}\ndeadline=${request.deadlineAt}`,
                security: "",
                securityLabel: "",
                securityUrl: "",
                amount: "",
                network: "",
                asset: "",
                selected: 0,
                workerApproval: request,
              }
            : null;
        });
        // Polled every tick — only a real change may re-render the rail.
        const key = JSON.stringify(snap);
        if (key === backgroundSnapshotKeyRef.current) return;
        backgroundSnapshotKeyRef.current = key;
        setBackgroundSnapshot(snap);
      })
      .catch((err: unknown) => {
        logger.warn("ui", "background job snapshot failed — rail may show stale job states", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }, [agent, setPendingPaymentApproval]);
  const agentActivities = useMemo(
    () => collectAgentActivities(messages, activeToolCalls, backgroundSnapshot),
    [messages, activeToolCalls, backgroundSnapshot],
  );
  const jobRows = useMemo(() => orderForJobsView(agentActivities), [agentActivities]);
  const [showJobsModal, setShowJobsModal] = useState(false);
  const showJobsModalRef = useRef(false);
  useEffect(() => {
    showJobsModalRef.current = showJobsModal;
  }, [showJobsModal]);
  const [jobsModalIndex, setJobsModalIndex] = useState(0);
  const [jobsExpandedId, setJobsExpandedId] = useState<string | null>(null);
  useEffect(() => {
    setJobsModalIndex((idx) => Math.max(0, Math.min(idx, Math.max(0, jobRows.length - 1))));
  }, [jobRows.length]);
  return {
    refreshBackgroundSnapshot,
    setJobsModalIndex,
    setJobsExpandedId,
    setShowJobsModal,
    showJobsModal,
    jobRows,
    jobsModalIndex,
    showJobsModalRef,
    agentActivities,
    jobsExpandedId,
  };
}
