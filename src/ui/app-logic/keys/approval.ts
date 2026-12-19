/**
 * keys/approval.ts — one job: handle keys while the payment / tool-approval card owns the keyboard
 * (move between rows, toggle, approve or deny).
 */
import type { KeyEvent } from "@opentui/core";
import type { RefObject } from "react";
import { PASS } from "./pass.js";
import type { ToastLevel } from "../../components/Toast.js";
import { isApprovalAllowed, type LiveUpdate, toggleApprovalSelection } from "../../live-state.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import { handlePermissionsSlash } from "../../slash/permissions.js";
import type { PaymentApprovalCard } from "../../types.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { ToolApprovalAskInfo } from "../../../orchestrator/tool-approval.js";
import { logger } from "../../../utils/logger.js";

export interface ApprovalKeyCtx {
  agent: Agent;
  closeApprovalEvent: (
    close:
      | { kind: "answered"; allowed: boolean }
      | { kind: "cancel" }
      | { kind: "withdrawn"; reason: string; notice: string },
    onlyQuestionId?: string,
  ) => void;
  model: string;
  pushToast: (level: ToastLevel, text: string) => void;
  refreshBackgroundSnapshot: () => void;
  setPendingPaymentApproval: (update: LiveUpdate<PaymentApprovalCard | null>) => void;
  settleToolApproval: (info: ToolApprovalAskInfo, verdict: "allow" | "deny") => void;
  workerApprovalDecisionsRef: RefObject<Set<string>>;
}

export function handleApprovalKey(
  key: KeyEvent,
  ctx: ApprovalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
  approvalCardNow: PaymentApprovalCard | null,
): typeof PASS | undefined {
  const {
    agent,
    closeApprovalEvent,
    model,
    pushToast,
    refreshBackgroundSnapshot,
    setPendingPaymentApproval,
    settleToolApproval,
    workerApprovalDecisionsRef,
  } = ctx;
  if (approvalCardNow && modalOwnsKeyboard(modalOwnerNow, "payment-approval")) {
    if (approvalCardNow.workerApproval && !key.ctrl && !key.meta && ["a", "y"].includes(key.name.toLowerCase())) {
      const mode = key.name.toLowerCase() === "a" ? "auto" : "yolo";
      void Promise.resolve(
        handlePermissionsSlash([mode], {
          cwd: agent.getCwd(),
          tenantId: "local",
          defaultProvider: agent.getProviderId(),
          defaultModel: model,
          getPermissionMode: () => agent.effectivePermissionMode,
          setPermissionMode: (next) => agent.setPermissionModeFromUser(next),
        }),
      )
        .then((message) => {
          pushToast("info", message);
          refreshBackgroundSnapshot();
        })
        .catch((error) => {
          logger.file("warn", "ui", "User permission change failed", { error: String(error) });
          pushToast("error", String(error));
        });
      return;
    }
    if (isEscapeKey(key)) {
      const request = approvalCardNow.workerApproval;
      closeApprovalEvent({ kind: "cancel" });
      setPendingPaymentApproval(null);
      if (approvalCardNow.toolApproval) {
        settleToolApproval(approvalCardNow.toolApproval, "deny");
      } else if (request) {
        workerApprovalDecisionsRef.current.add(request.id);
        void agent
          .respondToWorkerApproval(request, false)
          .catch((err: unknown) => {
            logger.file("warn", "ui", "Worker approval denial failed", {
              requestId: request.id,
              error: String(err),
            });
            pushToast("warn", err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            workerApprovalDecisionsRef.current.delete(request.id);
            refreshBackgroundSnapshot();
          });
      }
      return;
    }
    if (key.name === "up" || key.name === "down") {
      setPendingPaymentApproval((p) => (p ? { ...p, selected: toggleApprovalSelection(p.selected) } : p));
      return;
    }
    if (key.name === "return") {
      // Live ref, not the closure: a Down in the same stdin chunk has
      // already moved the ref to Deny even though React has not re-rendered.
      const approved = isApprovalAllowed(approvalCardNow.selected);
      const toolApproval = approvalCardNow.toolApproval;
      const request = approvalCardNow.workerApproval;
      closeApprovalEvent({ kind: "answered", allowed: approved });
      setPendingPaymentApproval(null);
      if (request) {
        workerApprovalDecisionsRef.current.add(request.id);
        void agent
          .respondToWorkerApproval(request, approved)
          .catch((err: unknown) => {
            logger.file("warn", "ui", "Worker approval decision failed", {
              requestId: request.id,
              error: String(err),
            });
            pushToast("warn", err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            workerApprovalDecisionsRef.current.delete(request.id);
            refreshBackgroundSnapshot();
          });
      } else if (toolApproval) {
        // Resolves the awaiting execute in the SAME turn: the tool runs (or
        // returns a denial result) and the model continues — no new turn.
        settleToolApproval(toolApproval, approved ? "allow" : "deny");
      }
      return;
    }
    return;
  }
  return PASS;
}
