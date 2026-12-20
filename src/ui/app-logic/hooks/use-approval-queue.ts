/**
 * hooks/use-approval-queue.ts — one job: own the approval card: the pending payment/tool approval (with
 * its live ref), the FIFO of main-agent tool approvals awaiting a decision, the worker-approval decisions
 * and preview scroll ref, and registering this UI as the worker-approval controller.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useLiveState } from "../../live-state.js";
import type { PaymentApprovalCard } from "../../types.js";
import { useEffect, useRef } from "react";
import type { ToolApprovalAskInfo } from "../../../orchestrator/tool-approval.js";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface ApprovalQueueParams {
  agent: Agent;
}

export function useApprovalQueue(params: ApprovalQueueParams) {
  const { agent } = params;
  // Live mirror read by handleKey: the approve/deny decision must follow the
  // row the user moved to, never the last render (Down+Enter in one stdin
  // chunk approved before this — see live-state.ts). Every writer goes through
  // the live setter, so the ref is never behind React state.
  const [pendingPaymentApproval, setPendingPaymentApproval, pendingPaymentApprovalRef] =
    useLiveState<PaymentApprovalCard | null>(null);
  // Main-agent tool approvals awaiting a decision, FIFO. The card shows the head;
  // each entry's resolve() unblocks the tool's execute inside the live turn.
  const toolApprovalQueueRef = useRef<
    Array<{ info: ToolApprovalAskInfo; resolve: (verdict: "allow" | "deny") => void }>
  >([]);
  const workerApprovalDecisionsRef = useRef(new Set<string>());
  const workerApprovalScrollRef = useRef<ScrollBoxRenderable>(null);
  useEffect(() => {
    agent.setWorkerApprovalController(true);
    return () => agent.setWorkerApprovalController(false);
  }, [agent]);
  return {
    pendingPaymentApproval,
    setPendingPaymentApproval,
    pendingPaymentApprovalRef,
    toolApprovalQueueRef,
    workerApprovalDecisionsRef,
    workerApprovalScrollRef,
  };
}
