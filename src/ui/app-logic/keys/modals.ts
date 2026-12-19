/**
 * keys/modals.ts — one job: handle keys while a list/editor modal owns the keyboard: the update
 * modal, the MCP editor and MCP modal, the subagent editor and subagents modal, the schedule and jobs
 * modals, the connect modal and the API-key modal (one handler per modal).
 */
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import { SUBAGENT_EDITOR_FIELDS } from "../../agents-modal";
import type { SubagentBrowseRow } from "../../agents-modal.js";
import type { ToastLevel } from "../../components/Toast.js";
import { CONNECT_CHANNELS } from "../../constants.js";
import { createEmptyMcpEditorDraft, type McpEditorDraft } from "../../mcp-modal-types";
import type { McpBrowserRow, McpEditorField } from "../../mcp-modal-types.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import type { ScheduleBrowseRow } from "../../schedule-modal.js";
import type { AgentActivity } from "../../utils/agent-activities.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { POPULAR_MCP_CATALOG } from "../../../mcp/catalog";
import { signInMcpOAuth } from "../../../mcp/oauth-signin.js";
import { MODELS } from "../../../models/registry.js";
import type { StoredSchedule } from "../../../tools/schedule";
import { logger } from "../../../utils/logger.js";
import type { CustomSubagentConfig, McpServerConfig } from "../../../utils/settings";

export interface ModalKeyCtx {
  agentRows: SubagentBrowseRow[];
  agentsEditorField: "name" | "instruction" | "model";
  agentsModalIndex: number;
  beginTelegramFromConnect: () => void;
  closeApiKeyModal: () => void;
  connectModalIndex: number;
  cycleMcpEditorTransport: (direction?: 1 | -1) => void;
  deleteSavedMcp: (server: McpServerConfig) => void;
  editingSubagent: CustomSubagentConfig | null;
  editSavedMcp: (server: McpServerConfig) => void;
  jobRows: AgentActivity[];
  jobsModalIndex: number;
  mcpEditorField: McpEditorField;
  mcpEditorFields: McpEditorField[];
  mcpModalIndex: number;
  mcpRows: McpBrowserRow[];
  openCatalogMcp: (entry: (typeof POPULAR_MCP_CATALOG)[number]) => void;
  openMcpEditor: (draft: McpEditorDraft, editingId?: string | null) => void;
  openSubagentEditor: (agent: CustomSubagentConfig | null) => void;
  pushToast: (level: ToastLevel, text: string) => void;
  removeEditingSubagent: () => void;
  removeSchedule: (schedule: StoredSchedule) => void;
  runUpdateFromUi: () => void;
  scheduleModalIndex: number;
  scheduleRows: ScheduleBrowseRow[];
  setAgentsEditorError: Dispatch<SetStateAction<string | null>>;
  setAgentsEditorField: Dispatch<SetStateAction<"name" | "instruction" | "model">>;
  setAgentsEditorModelIndex: Dispatch<SetStateAction<number>>;
  setAgentsModalIndex: Dispatch<SetStateAction<number>>;
  setAgentsSearchQuery: Dispatch<SetStateAction<string>>;
  setConnectModalIndex: Dispatch<SetStateAction<number>>;
  setEditingMcpId: Dispatch<SetStateAction<string | null>>;
  setEditingSubagent: Dispatch<SetStateAction<CustomSubagentConfig | null>>;
  setJobsExpandedId: Dispatch<SetStateAction<string | null>>;
  setJobsModalIndex: Dispatch<SetStateAction<number>>;
  setMcpEditorError: Dispatch<SetStateAction<string | null>>;
  setMcpEditorField: Dispatch<SetStateAction<McpEditorField>>;
  setMcpModalIndex: Dispatch<SetStateAction<number>>;
  setMcpSearchQuery: Dispatch<SetStateAction<string>>;
  setScheduleModalIndex: Dispatch<SetStateAction<number>>;
  setScheduleSearchQuery: Dispatch<SetStateAction<string>>;
  setShowAgentsEditor: Dispatch<SetStateAction<boolean>>;
  setShowAgentsModal: Dispatch<SetStateAction<boolean>>;
  setShowConnectModal: Dispatch<SetStateAction<boolean>>;
  setShowJobsModal: Dispatch<SetStateAction<boolean>>;
  setShowMcpEditor: Dispatch<SetStateAction<boolean>>;
  setShowMcpModal: Dispatch<SetStateAction<boolean>>;
  setShowScheduleModal: Dispatch<SetStateAction<boolean>>;
  setShowUpdateModal: Dispatch<SetStateAction<boolean>>;
  showAgentsEditorRef: RefObject<boolean>;
  showAgentsModalRef: RefObject<boolean>;
  showApiKeyModalRef: RefObject<boolean>;
  showConnectModalRef: RefObject<boolean>;
  showJobsModalRef: RefObject<boolean>;
  showMcpEditorRef: RefObject<boolean>;
  showMcpModalRef: RefObject<boolean>;
  showScheduleDetails: (schedule: StoredSchedule) => void;
  showScheduleModalRef: RefObject<boolean>;
  showUpdateModalRef: RefObject<boolean>;
  stopBackgroundJob: (row: AgentActivity) => void;
  submitApiKey: () => void;
  submitMcpEditor: () => void;
  submitSubagentEditor: () => void;
  toggleSavedMcp: (server: McpServerConfig) => void;
}

export function handleUpdateModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const { runUpdateFromUi, setShowUpdateModal, showUpdateModalRef } = ctx;
  if (showUpdateModalRef.current && modalOwnsKeyboard(modalOwnerNow, "update-modal")) {
    if (isEscapeKey(key)) {
      setShowUpdateModal(false);
      return;
    }
    if (key.name === "return") {
      runUpdateFromUi();
      return;
    }
    return;
  }
  return PASS;
}

export function handleMcpEditorKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    cycleMcpEditorTransport,
    mcpEditorField,
    mcpEditorFields,
    setMcpEditorError,
    setMcpEditorField,
    setMcpSearchQuery,
    setShowMcpEditor,
    showMcpEditorRef,
    submitMcpEditor,
  } = ctx;
  if (showMcpEditorRef.current && modalOwnsKeyboard(modalOwnerNow, "mcp-editor")) {
    if (isEscapeKey(key)) {
      setShowMcpEditor(false);
      setMcpEditorError(null);
      setMcpSearchQuery("");
      return;
    }
    if (key.name === "return") {
      submitMcpEditor();
      return;
    }
    if (mcpEditorField === "transport" && (key.name === "left" || key.name === "right")) {
      cycleMcpEditorTransport(key.name === "left" ? -1 : 1);
      return;
    }
    if (key.name === "tab") {
      const idx = mcpEditorFields.indexOf(mcpEditorField);
      const nextIdx = (idx + (key.shift ? -1 : 1) + mcpEditorFields.length) % mcpEditorFields.length;
      setMcpEditorField(mcpEditorFields[nextIdx]);
      return;
    }
    if (mcpEditorField === "transport") {
      return;
    }
  }
  return PASS;
}

export function handleSubagentEditorKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    agentsEditorField,
    editingSubagent,
    removeEditingSubagent,
    setAgentsEditorError,
    setAgentsEditorField,
    setAgentsEditorModelIndex,
    setShowAgentsEditor,
    showAgentsEditorRef,
    submitSubagentEditor,
  } = ctx;
  if (showAgentsEditorRef.current && modalOwnsKeyboard(modalOwnerNow, "subagent-editor")) {
    if (isEscapeKey(key)) {
      setShowAgentsEditor(false);
      setAgentsEditorError(null);
      return;
    }
    if (key.name === "x" && key.ctrl && editingSubagent) {
      removeEditingSubagent();
      return;
    }
    if (key.name === "return") {
      submitSubagentEditor();
      return;
    }
    if (
      agentsEditorField === "model" &&
      (key.name === "up" ||
        key.name === "down" ||
        key.name === "left" ||
        key.name === "right" ||
        key.name === "j" ||
        key.name === "k")
    ) {
      const decrement = key.name === "up" || key.name === "left" || key.name === "k";
      setAgentsEditorModelIndex((index) =>
        decrement ? Math.max(0, index - 1) : Math.min(MODELS.length - 1, index + 1),
      );
      return;
    }
    if (key.name === "tab") {
      const index = SUBAGENT_EDITOR_FIELDS.indexOf(agentsEditorField);
      const nextIndex = (index + (key.shift ? -1 : 1) + SUBAGENT_EDITOR_FIELDS.length) % SUBAGENT_EDITOR_FIELDS.length;
      setAgentsEditorField(SUBAGENT_EDITOR_FIELDS[nextIndex]);
      return;
    }
    if (agentsEditorField === "model") {
      return;
    }
  }
  return PASS;
}

export function handleMcpModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    deleteSavedMcp,
    editSavedMcp,
    mcpModalIndex,
    mcpRows,
    openCatalogMcp,
    openMcpEditor,
    pushToast,
    setEditingMcpId,
    setMcpEditorError,
    setMcpModalIndex,
    setMcpSearchQuery,
    setShowMcpEditor,
    setShowMcpModal,
    showMcpEditorRef,
    showMcpModalRef,
    toggleSavedMcp,
  } = ctx;
  if (showMcpModalRef.current && modalOwnsKeyboard(modalOwnerNow, "mcp-modal")) {
    const row = mcpRows[mcpModalIndex];
    if (isEscapeKey(key)) {
      // Write the refs NOW, not in the post-commit effect: keys queued behind this Escape in
      // the same stdin chunk run against this closure before React re-renders, and would still
      // see the modal as open — typed text lands in the search box and Enter toggles the
      // highlighted saved server (tests/harness/mcp-oauth.spec.ts, CI runs 43173666474 and 43000599014).
      showMcpEditorRef.current = false;
      showMcpModalRef.current = false;
      setShowMcpEditor(false);
      setShowMcpModal(false);
      setMcpSearchQuery("");
      setEditingMcpId(null);
      setMcpEditorError(null);
      return;
    }
    if (key.name === "up") {
      setMcpModalIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setMcpModalIndex((i) => Math.min(mcpRows.length - 1, i + 1));
      return;
    }
    if (key.name === "return") {
      if (row?.kind === "server") {
        toggleSavedMcp(row.server);
      } else if (row?.kind === "catalog") {
        openCatalogMcp(row.entry);
      } else {
        openMcpEditor(createEmptyMcpEditorDraft());
      }
      return;
    }
    if (key.name === "a" && key.ctrl) {
      openMcpEditor(createEmptyMcpEditorDraft());
      return;
    }
    if (key.name === "e" && key.ctrl && row?.kind === "server") {
      editSavedMcp(row.server);
      return;
    }
    if (key.name === "o" && key.ctrl && row?.kind === "server") {
      const oauthServer = row.server;
      signInMcpOAuth(oauthServer)
        .then((started) => {
          if (started.status === "authorized") {
            pushToast("info", `${oauthServer.label}: signed in.`);
            return;
          }
          pushToast(
            "info",
            started.browserOpened
              ? `${oauthServer.label}: finish sign-in in your browser.`
              : `${oauthServer.label}: open this URL to sign in: ${started.authUrl ?? "(none)"}`,
          );
          return started.completion.then((outcome) => {
            pushToast(
              outcome.ok ? "info" : "error",
              outcome.ok
                ? `${oauthServer.label}: signed in — tools available next turn.`
                : `${oauthServer.label}: sign-in failed — ${outcome.error}`,
            );
          });
        })
        .catch((err) => {
          logger.error("mcp", `oauth sign-in failed: ${err?.message}`, { serverId: oauthServer.id });
          pushToast("error", `${oauthServer.label}: sign-in failed — ${err?.message ?? String(err)}`);
        });
      return;
    }
    if (key.name === "x" && key.ctrl && row?.kind === "server") {
      deleteSavedMcp(row.server);
      return;
    }
    if (key.name === "backspace") {
      setMcpSearchQuery((q) => q.slice(0, -1));
      setMcpModalIndex(0);
      return;
    }
    if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      setMcpSearchQuery((q) => q + key.sequence);
      setMcpModalIndex(0);
      return;
    }
    return;
  }
  return PASS;
}

export function handleScheduleModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    removeSchedule,
    scheduleModalIndex,
    scheduleRows,
    setScheduleModalIndex,
    setScheduleSearchQuery,
    setShowScheduleModal,
    showScheduleDetails,
    showScheduleModalRef,
  } = ctx;
  if (showScheduleModalRef.current && modalOwnsKeyboard(modalOwnerNow, "schedule-modal")) {
    const row = scheduleRows[scheduleModalIndex];
    if (isEscapeKey(key)) {
      setShowScheduleModal(false);
      setScheduleSearchQuery("");
      return;
    }
    if (key.name === "up") {
      setScheduleModalIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (key.name === "down") {
      setScheduleModalIndex((index) => Math.min(Math.max(0, scheduleRows.length - 1), index + 1));
      return;
    }
    if (key.name === "return") {
      if (row?.kind === "schedule") {
        showScheduleDetails(row.schedule);
      }
      return;
    }
    if (key.name === "x" && key.ctrl && row?.kind === "schedule") {
      removeSchedule(row.schedule);
      return;
    }
    if (key.name === "backspace") {
      setScheduleSearchQuery((query) => query.slice(0, -1));
      setScheduleModalIndex(0);
      return;
    }
    if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      setScheduleSearchQuery((query) => query + key.sequence);
      setScheduleModalIndex(0);
      return;
    }
    return;
  }
  return PASS;
}

export function handleJobsModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    jobRows,
    jobsModalIndex,
    setJobsExpandedId,
    setJobsModalIndex,
    setShowJobsModal,
    showJobsModalRef,
    stopBackgroundJob,
  } = ctx;
  if (showJobsModalRef.current && modalOwnsKeyboard(modalOwnerNow, "jobs-modal")) {
    const row = jobRows[jobsModalIndex];
    if (isEscapeKey(key)) {
      setShowJobsModal(false);
      setJobsExpandedId(null);
      return;
    }
    if (key.name === "up") {
      setJobsModalIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (key.name === "down") {
      setJobsModalIndex((index) => Math.min(Math.max(0, jobRows.length - 1), index + 1));
      return;
    }
    if (key.name === "return") {
      if (row) setJobsExpandedId((open) => (open === row.id ? null : row.id));
      return;
    }
    if (key.name === "x" && key.ctrl && row) {
      stopBackgroundJob(row);
      return;
    }
    return;
  }
  return PASS;
}

export function handleSubagentsModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    agentRows,
    agentsModalIndex,
    openSubagentEditor,
    setAgentsEditorError,
    setAgentsModalIndex,
    setAgentsSearchQuery,
    setEditingSubagent,
    setShowAgentsEditor,
    setShowAgentsModal,
    showAgentsEditorRef,
    showAgentsModalRef,
  } = ctx;
  if (
    showAgentsModalRef.current &&
    !showAgentsEditorRef.current &&
    modalOwnsKeyboard(modalOwnerNow, "subagents-modal")
  ) {
    const row = agentRows[agentsModalIndex];
    if (isEscapeKey(key)) {
      setShowAgentsModal(false);
      setShowAgentsEditor(false);
      setAgentsSearchQuery("");
      setEditingSubagent(null);
      setAgentsEditorError(null);
      return;
    }
    if (key.name === "up") {
      setAgentsModalIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (key.name === "down") {
      setAgentsModalIndex((index) => Math.min(Math.max(0, agentRows.length - 1), index + 1));
      return;
    }
    if (key.name === "return") {
      if (row?.kind === "agent") {
        openSubagentEditor(row.agent);
      }
      return;
    }
    if (key.name === "a" && key.ctrl) {
      openSubagentEditor(null);
      return;
    }
    if (key.name === "backspace") {
      setAgentsSearchQuery((query) => query.slice(0, -1));
      setAgentsModalIndex(0);
      return;
    }
    if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      setAgentsSearchQuery((query) => query + key.sequence);
      setAgentsModalIndex(0);
      return;
    }
    return;
  }
  return PASS;
}

export function handleConnectModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    beginTelegramFromConnect,
    connectModalIndex,
    setConnectModalIndex,
    setShowConnectModal,
    showConnectModalRef,
  } = ctx;
  if (showConnectModalRef.current && modalOwnsKeyboard(modalOwnerNow, "connect-modal")) {
    if (isEscapeKey(key)) {
      setShowConnectModal(false);
      return;
    }
    if (key.name === "up") {
      setConnectModalIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "down") {
      setConnectModalIndex((i) => Math.min(CONNECT_CHANNELS.length - 1, i + 1));
      return;
    }
    if (key.name === "return") {
      const ch = CONNECT_CHANNELS[connectModalIndex];
      if (ch?.id === "telegram") beginTelegramFromConnect();
      return;
    }
    return;
  }
  return PASS;
}

export function handleApiKeyModalKey(
  key: KeyEvent,
  ctx: ModalKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const { closeApiKeyModal, showApiKeyModalRef, submitApiKey } = ctx;
  if (showApiKeyModalRef.current && modalOwnsKeyboard(modalOwnerNow, "api-key-modal")) {
    if (isEscapeKey(key)) {
      closeApiKeyModal();
      return;
    }
    if (key.name === "return") {
      submitApiKey();
    }
    return;
  }
  return PASS;
}
