/**
 * hooks/use-modal-editor-actions.ts — one job: the save/remove/submit actions behind the list/editor
 * modals: open and stop /jobs entries, show/remove a schedule, open/submit/remove a sub-agent in its
 * editor, submit the MCP editor and cycle its transport, plus the MCP editor's transport sync effect and
 * the MCP/schedule modal index clamps. A contiguous run of useAppLogic's hooks, called at the same spot;
 * params keep their original names so every deps array reads as before.
 */
import { toMcpServerId, validateMcpServerConfig } from "../../../mcp/validate";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { StoredSchedule } from "../../../tools/schedule";
import type { ChatEntry } from "../../../types/index";
import {
  type CustomSubagentConfig,
  loadMcpServers,
  loadValidSubAgents,
  type McpServerConfig,
  isReservedSubagentName,
  type McpRemoteTransport,
  saveMcpServers,
  saveUserSettings,
} from "../../../utils/settings";
import type { McpEditorDraft } from "../../mcp-modal-types";
import type { McpBrowserRow, McpEditorField } from "../../mcp-modal-types.js";
import { buildAssistantEntry, formatScheduleDetails } from "../../utils/format.js";
import type { TextareaRenderable } from "@opentui/core";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect } from "react";
import { parseEnvLines, parseHeaderLines } from "../../../mcp/parse-headers";
import { getModelIds, MODELS, normalizeModelId } from "../../../models/registry.js";
import type { ScheduleBrowseRow } from "../../schedule-modal.js";
import type { AgentActivity } from "../../utils/agent-activities.js";
import type { ToastLevel } from "../../components/Toast.js";

export interface ModalEditorActionsParams {
  /** useAppLogic's module-load `getCurrentModel()` (evaluated once, in UAL). */
  DEFAULT_MODEL: string;
  agent: Agent;
  agentsEditorModelIndex: number;
  editingMcpId: string | null;
  editingSubagent: CustomSubagentConfig | null;
  mcpArgsRef: RefObject<TextareaRenderable | null>;
  mcpCommandRef: RefObject<TextareaRenderable | null>;
  mcpCwdRef: RefObject<TextareaRenderable | null>;
  mcpEditorDraft: McpEditorDraft;
  mcpEnvRef: RefObject<TextareaRenderable | null>;
  mcpHeadersRef: RefObject<TextareaRenderable | null>;
  mcpLabelRef: RefObject<TextareaRenderable | null>;
  mcpRows: McpBrowserRow[];
  mcpServers: McpServerConfig[];
  mcpUrlRef: RefObject<TextareaRenderable | null>;
  pushToast: (level: ToastLevel, text: string) => void;
  refreshBackgroundSnapshot: () => void;
  scheduleRows: ScheduleBrowseRow[];
  scrollToBottomForced: () => void;
  setAgentsEditorDraft: Dispatch<SetStateAction<{ name: string; instruction: string }>>;
  setAgentsEditorError: Dispatch<SetStateAction<string | null>>;
  setAgentsEditorField: Dispatch<SetStateAction<"name" | "instruction" | "model">>;
  setAgentsEditorModelIndex: Dispatch<SetStateAction<number>>;
  setAgentsEditorSyncKey: Dispatch<SetStateAction<number>>;
  setAgentsModalIndex: Dispatch<SetStateAction<number>>;
  setEditingMcpId: Dispatch<SetStateAction<string | null>>;
  setEditingSubagent: Dispatch<SetStateAction<CustomSubagentConfig | null>>;
  setJobsExpandedId: Dispatch<SetStateAction<string | null>>;
  setJobsModalIndex: Dispatch<SetStateAction<number>>;
  setMcpEditorDraft: Dispatch<SetStateAction<McpEditorDraft>>;
  setMcpEditorError: Dispatch<SetStateAction<string | null>>;
  setMcpEditorField: Dispatch<SetStateAction<McpEditorField>>;
  setMcpEditorSyncKey: Dispatch<SetStateAction<number>>;
  setMcpModalIndex: Dispatch<SetStateAction<number>>;
  setMcpSearchQuery: Dispatch<SetStateAction<string>>;
  setMcpServers: Dispatch<SetStateAction<McpServerConfig[]>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setScheduleModalIndex: Dispatch<SetStateAction<number>>;
  setSchedules: Dispatch<SetStateAction<StoredSchedule[]>>;
  setScheduleSearchQuery: Dispatch<SetStateAction<string>>;
  setShowAgentsEditor: Dispatch<SetStateAction<boolean>>;
  setShowAgentsModal: Dispatch<SetStateAction<boolean>>;
  setShowJobsModal: Dispatch<SetStateAction<boolean>>;
  setShowMcpEditor: Dispatch<SetStateAction<boolean>>;
  setShowScheduleModal: Dispatch<SetStateAction<boolean>>;
  setSubAgents: Dispatch<SetStateAction<CustomSubagentConfig[]>>;
  showMcpEditor: boolean;
  snapshotMcpEditorDraft: () => McpEditorDraft;
  subagentInstructionRef: RefObject<TextareaRenderable | null>;
  subagentNameRef: RefObject<TextareaRenderable | null>;
  subAgents: CustomSubagentConfig[];
  syncStoredMcpServers: (servers: McpServerConfig[]) => void;
}

export function useModalEditorActions(params: ModalEditorActionsParams) {
  const {
    DEFAULT_MODEL,
    agent,
    agentsEditorModelIndex,
    editingMcpId,
    editingSubagent,
    mcpArgsRef,
    mcpCommandRef,
    mcpCwdRef,
    mcpEditorDraft,
    mcpEnvRef,
    mcpHeadersRef,
    mcpLabelRef,
    mcpRows,
    mcpServers,
    mcpUrlRef,
    pushToast,
    refreshBackgroundSnapshot,
    scheduleRows,
    scrollToBottomForced,
    setAgentsEditorDraft,
    setAgentsEditorError,
    setAgentsEditorField,
    setAgentsEditorModelIndex,
    setAgentsEditorSyncKey,
    setAgentsModalIndex,
    setEditingMcpId,
    setEditingSubagent,
    setJobsExpandedId,
    setJobsModalIndex,
    setMcpEditorDraft,
    setMcpEditorError,
    setMcpEditorField,
    setMcpEditorSyncKey,
    setMcpModalIndex,
    setMcpSearchQuery,
    setMcpServers,
    setMessages,
    setScheduleModalIndex,
    setSchedules,
    setScheduleSearchQuery,
    setShowAgentsEditor,
    setShowAgentsModal,
    setShowJobsModal,
    setShowMcpEditor,
    setShowScheduleModal,
    setSubAgents,
    showMcpEditor,
    snapshotMcpEditorDraft,
    subagentInstructionRef,
    subagentNameRef,
    subAgents,
    syncStoredMcpServers,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: setJobsExpandedId, setJobsModalIndex, setShowJobsModal are stable setter/ref/callback from useBackgroundJobs' useState (passed as params); deps kept byte-identical (hook-contract test)
  const openJobsModal = useCallback(() => {
    refreshBackgroundSnapshot();
    setJobsModalIndex(0);
    setJobsExpandedId(null);
    setShowJobsModal(true);
  }, [refreshBackgroundSnapshot]);
  const stopBackgroundJob = useCallback(
    (row: AgentActivity) => {
      if (!row.job || row.status !== "running") return;
      void agent
        .stopBackgroundJob(row.job)
        .then((result) => pushToast(result.success ? "info" : "warn", result.output || result.error || ""))
        .catch((err: unknown) => pushToast("error", err instanceof Error ? err.message : String(err)))
        .finally(refreshBackgroundSnapshot);
    },
    [agent, pushToast, refreshBackgroundSnapshot],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setMessages is stable, setScheduleModalIndex is stable useState setter from useAgentEditor hook
  const showScheduleDetails = useCallback(
    (schedule: StoredSchedule) => {
      void agent
        .getScheduleDaemonStatus()
        .then((status) => {
          setMessages((prev) => [...prev, buildAssistantEntry(formatScheduleDetails(schedule, status))]);
          setShowScheduleModal(false);
          setScheduleSearchQuery("");
          setTimeout(scrollToBottomForced, 10);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          setMessages((prev) => [...prev, buildAssistantEntry(`Failed to load schedule details: ${message}`)]);
        });
    },
    [agent, scrollToBottomForced],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setSchedules is stable useState setter from useAgentEditor hook
  const removeSchedule = useCallback(
    (schedule: StoredSchedule) => {
      void agent
        .removeSchedule(schedule.id)
        .then(async (message) => {
          const latest = await agent.listSchedules();
          setSchedules(latest);
          setScheduleModalIndex((index) => Math.max(0, Math.min(index, Math.max(0, latest.length - 1))));
          setMessages((prev) => [...prev, buildAssistantEntry(message)]);
          setTimeout(scrollToBottomForced, 10);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          setMessages((prev) => [...prev, buildAssistantEntry(`Failed to remove schedule: ${message}`)]);
        });
    },
    [agent, scrollToBottomForced],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: all setters are stable useState setters from useAgentEditor hook
  const openSubagentEditor = useCallback((agent: CustomSubagentConfig | null) => {
    setEditingSubagent(agent);
    if (agent) {
      setAgentsEditorDraft({ name: agent.name, instruction: agent.instruction });
      setAgentsEditorModelIndex(
        Math.max(
          0,
          MODELS.findIndex((model) => model.id === normalizeModelId(agent.model)),
        ),
      );
    } else {
      setAgentsEditorDraft({ name: "", instruction: "" });
      setAgentsEditorModelIndex(
        Math.max(
          0,
          MODELS.findIndex((model) => model.id === DEFAULT_MODEL),
        ),
      );
    }
    setAgentsEditorField("name");
    setAgentsEditorError(null);
    setAgentsEditorSyncKey((n) => n + 1);
    setShowAgentsEditor(true);
    setShowAgentsModal(true);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: all setters are stable useState setters from useAgentEditor hook
  const submitSubagentEditor = useCallback(() => {
    const name = (subagentNameRef.current?.plainText || "").trim();
    const instruction = subagentInstructionRef.current?.plainText || "";
    const model = MODELS[agentsEditorModelIndex]?.id;

    if (!name) {
      setAgentsEditorError("Name is required.");
      return;
    }
    if (isReservedSubagentName(name)) {
      setAgentsEditorError('Names "general" and "explore" are reserved.');
      return;
    }
    if (!model || !getModelIds().includes(model)) {
      setAgentsEditorError("Pick a valid model.");
      return;
    }

    const next = [...subAgents];
    if (editingSubagent) {
      const index = next.findIndex((item) => item.name === editingSubagent.name);
      if (index >= 0) next.splice(index, 1);
    }

    if (next.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      setAgentsEditorError("Another sub-agent already uses this name.");
      return;
    }

    next.push({ name, model, instruction });
    saveUserSettings({ subAgents: next });
    setSubAgents(loadValidSubAgents());
    setShowAgentsEditor(false);
    setEditingSubagent(null);
    setAgentsEditorError(null);
  }, [agentsEditorModelIndex, editingSubagent, subAgents]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: setters from useAgentEditor are stable useState setters
  const removeEditingSubagent = useCallback(() => {
    if (!editingSubagent) return;

    const next = subAgents.filter((item) => item.name !== editingSubagent.name);
    saveUserSettings({ subAgents: next });
    setSubAgents(loadValidSubAgents());
    setShowAgentsEditor(false);
    setEditingSubagent(null);
    setAgentsEditorError(null);
    setAgentsModalIndex(0);
  }, [editingSubagent, subAgents]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: setters from useMcpEditor are stable useState setters
  const submitMcpEditor = useCallback(() => {
    const draft: McpEditorDraft = {
      label: mcpLabelRef.current?.plainText || "",
      transport: mcpEditorDraft.transport,
      url: mcpUrlRef.current?.plainText || "",
      headersText: mcpHeadersRef.current?.plainText || "",
      command: mcpCommandRef.current?.plainText || "",
      argsText: mcpArgsRef.current?.plainText || "",
      cwd: mcpCwdRef.current?.plainText || "",
      envText: mcpEnvRef.current?.plainText || "",
    };

    const baseId = toMcpServerId(draft.label);
    const currentServers = loadMcpServers();

    const conflictingServer = currentServers.find((s) => s.id === baseId && s.id !== editingMcpId);
    if (conflictingServer) {
      setMcpEditorError(`Only one protocol is supported per MCP. Edit "${conflictingServer.label}" instead.`);
      return;
    }

    const id = editingMcpId ?? baseId;

    const server: McpServerConfig = {
      id,
      label: draft.label.trim(),
      enabled: true,
      transport: draft.transport,
      ...(draft.transport === "stdio"
        ? {
            command: draft.command.trim(),
            args: draft.argsText
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean),
            cwd: draft.cwd.trim() || undefined,
            env: Object.keys(parseEnvLines(draft.envText)).length ? parseEnvLines(draft.envText) : undefined,
          }
        : {
            url: draft.url.trim(),
            headers: Object.keys(parseHeaderLines(draft.headersText)).length
              ? parseHeaderLines(draft.headersText)
              : undefined,
            env: Object.keys(parseEnvLines(draft.envText)).length ? parseEnvLines(draft.envText) : undefined,
          }),
    };

    const validation = validateMcpServerConfig(server);
    if (!validation.ok) {
      setMcpEditorError(validation.error);
      return;
    }

    const nextServers = editingMcpId
      ? currentServers.map((item) =>
          item.id === editingMcpId ? { ...server, id: editingMcpId, enabled: item.enabled } : item,
        )
      : [...currentServers, server];
    saveMcpServers(nextServers);
    setMcpServers(nextServers);
    setShowMcpEditor(false);
    setEditingMcpId(null);
    setMcpEditorError(null);
    setMcpSearchQuery("");
    setMcpModalIndex(
      Math.max(
        0,
        nextServers.findIndex((item) => item.id === (editingMcpId ?? server.id)),
      ),
    );
  }, [editingMcpId, mcpEditorDraft.transport]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: setters from useMcpEditor are stable useState setters
  const cycleMcpEditorTransport = useCallback(
    (direction: 1 | -1 = 1) => {
      const draft = snapshotMcpEditorDraft();
      const order: Array<McpRemoteTransport | "stdio"> = ["stdio", "http", "sse"];
      const currentIndex = order.indexOf(draft.transport);
      const nextTransport = order[(currentIndex + direction + order.length) % order.length];
      const nextDraft = { ...draft, transport: nextTransport };
      setMcpEditorDraft(nextDraft);
      setMcpEditorField("transport");
      setMcpEditorSyncKey((n) => n + 1);

      if (!editingMcpId) return;

      const existing = mcpServers.find((server) => server.id === editingMcpId);
      if (!existing) return;

      const optimisticServer: McpServerConfig = {
        id: existing.id,
        label: nextDraft.label.trim() || existing.label,
        enabled: existing.enabled,
        transport: nextTransport,
        ...(nextTransport === "stdio"
          ? {
              command: nextDraft.command.trim() || existing.command,
              args: nextDraft.argsText
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
              cwd: nextDraft.cwd.trim() || undefined,
              env: Object.keys(parseEnvLines(nextDraft.envText)).length ? parseEnvLines(nextDraft.envText) : undefined,
            }
          : {
              url: nextDraft.url.trim() || existing.url,
              headers: Object.keys(parseHeaderLines(nextDraft.headersText)).length
                ? parseHeaderLines(nextDraft.headersText)
                : undefined,
              env: Object.keys(parseEnvLines(nextDraft.envText)).length ? parseEnvLines(nextDraft.envText) : undefined,
            }),
      };

      syncStoredMcpServers(mcpServers.map((server) => (server.id === editingMcpId ? optimisticServer : server)));
    },
    [editingMcpId, mcpServers, snapshotMcpEditorDraft, syncStoredMcpServers],
  );

  useEffect(() => {
    if (!showMcpEditor || !editingMcpId) return;

    const existing = mcpServers.find((server) => server.id === editingMcpId);
    if (!existing) return;
    if (existing.transport === mcpEditorDraft.transport) return;

    const syncedServer: McpServerConfig = {
      id: existing.id,
      label: mcpEditorDraft.label.trim() || existing.label,
      enabled: existing.enabled,
      transport: mcpEditorDraft.transport,
      ...(mcpEditorDraft.transport === "stdio"
        ? {
            command: mcpEditorDraft.command.trim() || undefined,
            args: mcpEditorDraft.argsText
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean),
            cwd: mcpEditorDraft.cwd.trim() || undefined,
            env: Object.keys(parseEnvLines(mcpEditorDraft.envText)).length
              ? parseEnvLines(mcpEditorDraft.envText)
              : undefined,
          }
        : {
            url: mcpEditorDraft.url.trim() || undefined,
            headers: Object.keys(parseHeaderLines(mcpEditorDraft.headersText)).length
              ? parseHeaderLines(mcpEditorDraft.headersText)
              : undefined,
            env: Object.keys(parseEnvLines(mcpEditorDraft.envText)).length
              ? parseEnvLines(mcpEditorDraft.envText)
              : undefined,
          }),
    };

    syncStoredMcpServers(mcpServers.map((server) => (server.id === editingMcpId ? syncedServer : server)));
  }, [editingMcpId, mcpEditorDraft, mcpServers, showMcpEditor, syncStoredMcpServers]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: setMcpModalIndex is a stable useState setter from useMcpEditor hook
  useEffect(() => {
    setMcpModalIndex((idx) => Math.max(0, Math.min(idx, Math.max(0, mcpRows.length - 1))));
  }, [mcpRows.length]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: setScheduleModalIndex is a stable useState setter from useAgentEditor hook
  useEffect(() => {
    setScheduleModalIndex((idx) => Math.max(0, Math.min(idx, Math.max(0, scheduleRows.length - 1))));
  }, [scheduleRows.length]);
  return {
    openJobsModal,
    cycleMcpEditorTransport,
    openSubagentEditor,
    removeEditingSubagent,
    removeSchedule,
    showScheduleDetails,
    stopBackgroundJob,
    submitMcpEditor,
    submitSubagentEditor,
  };
}
