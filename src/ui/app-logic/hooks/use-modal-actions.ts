/**
 * hooks/use-modal-actions.ts — one job: the open/edit actions of the list/editor modals: open the MCP
 * modal, open the MCP editor (blank, from the catalog, or on a saved server), toggle/delete a saved MCP
 * server, open the sub-agents and schedule modals. A contiguous run of useAppLogic's hooks (plain
 * callbacks), called at the same spot; params keep their original names so every deps array reads as
 * before.
 */
import type { POPULAR_MCP_CATALOG } from "../../../mcp/catalog";
import { toMcpServerId } from "../../../mcp/validate";
import type { Agent } from "../../../orchestrator/orchestrator";
import type { StoredSchedule } from "../../../tools/schedule";
import type { ChatEntry } from "../../../types/index";
import {
  type CustomSubagentConfig,
  loadMcpServers,
  loadValidSubAgents,
  type McpServerConfig,
} from "../../../utils/settings";
import { createEmptyMcpEditorDraft, type McpEditorDraft } from "../../mcp-modal-types";
import type { McpBrowserRow, McpEditorField } from "../../mcp-modal-types.js";
import { buildAssistantEntry } from "../../utils/format.js";
import type { TextareaRenderable } from "@opentui/core";
import { type Dispatch, type RefObject, type SetStateAction, useCallback } from "react";

export interface ModalActionsParams {
  agent: Agent;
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
  setAgentsEditorError: Dispatch<SetStateAction<string | null>>;
  setAgentsModalIndex: Dispatch<SetStateAction<number>>;
  setAgentsSearchQuery: Dispatch<SetStateAction<string>>;
  setEditingMcpId: Dispatch<SetStateAction<string | null>>;
  setEditingSubagent: Dispatch<SetStateAction<CustomSubagentConfig | null>>;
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
  setShowMcpEditor: Dispatch<SetStateAction<boolean>>;
  setShowMcpModal: Dispatch<SetStateAction<boolean>>;
  setShowScheduleModal: Dispatch<SetStateAction<boolean>>;
  setSubAgents: Dispatch<SetStateAction<CustomSubagentConfig[]>>;
  syncStoredMcpServers: (servers: McpServerConfig[]) => void;
}

export function useModalActions(params: ModalActionsParams) {
  const {
    agent,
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
    setAgentsEditorError,
    setAgentsModalIndex,
    setAgentsSearchQuery,
    setEditingMcpId,
    setEditingSubagent,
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
    setShowMcpEditor,
    setShowMcpModal,
    setShowScheduleModal,
    setSubAgents,
    syncStoredMcpServers,
  } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: mcpArgsRef, mcpCwdRef, mcpLabelRef, mcpUrlRef, mcpHeadersRef, mcpCommandRef, mcpEnvRef are stable setter/ref/callback from useAppLogic's useRef (passed as params); deps kept byte-identical (hook-contract test)
  const snapshotMcpEditorDraft = useCallback((): McpEditorDraft => {
    return {
      ...mcpEditorDraft,
      label: mcpLabelRef.current?.plainText ?? mcpEditorDraft.label,
      url: mcpUrlRef.current?.plainText ?? mcpEditorDraft.url,
      headersText: mcpHeadersRef.current?.plainText ?? mcpEditorDraft.headersText,
      command: mcpCommandRef.current?.plainText ?? mcpEditorDraft.command,
      argsText: mcpArgsRef.current?.plainText ?? mcpEditorDraft.argsText,
      cwd: mcpCwdRef.current?.plainText ?? mcpEditorDraft.cwd,
      envText: mcpEnvRef.current?.plainText ?? mcpEditorDraft.envText,
    };
  }, [mcpEditorDraft]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: all setters are stable useState setters from useMcpEditor hook
  const openMcpModal = useCallback(() => {
    const latest = loadMcpServers();
    setMcpServers(latest);
    setMcpSearchQuery("");
    setMcpModalIndex(0);
    setShowMcpModal(true);
    setShowMcpEditor(false);
    setEditingMcpId(null);
    setMcpEditorError(null);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: all setters are stable useState setters from useMcpEditor hook
  const openMcpEditor = useCallback((draft: McpEditorDraft, editingId: string | null = null) => {
    setMcpEditorDraft(draft);
    setEditingMcpId(editingId);
    setMcpEditorField("transport");
    setMcpEditorError(null);
    setMcpEditorSyncKey((n) => n + 1);
    setShowMcpEditor(true);
    setShowMcpModal(true);
  }, []);

  const openCatalogMcp = useCallback(
    (entry: (typeof POPULAR_MCP_CATALOG)[number]) => {
      const existing = mcpServers.find((server) => toMcpServerId(server.id) === toMcpServerId(entry.id));
      if (existing) {
        openMcpEditor(
          {
            label: existing.label,
            transport: existing.transport,
            url: existing.url ?? "",
            headersText: Object.entries(existing.headers ?? {})
              .map(([key, value]) => `${key}: ${value}`)
              .join("\n"),
            command: existing.command ?? "",
            argsText: (existing.args ?? []).join("\n"),
            cwd: existing.cwd ?? "",
            envText: Object.entries(existing.env ?? {})
              .map(([key, value]) => `${key}=${value}`)
              .join("\n"),
          },
          existing.id,
        );
        return;
      }
      openMcpEditor({
        ...createEmptyMcpEditorDraft(),
        label: entry.name,
        transport: entry.starterTransport ?? "stdio",
      });
    },
    [mcpServers, openMcpEditor],
  );

  const editSavedMcp = useCallback(
    (server: McpServerConfig) => {
      openMcpEditor(
        {
          label: server.label,
          transport: server.transport,
          url: server.url ?? "",
          headersText: Object.entries(server.headers ?? {})
            .map(([key, value]) => `${key}: ${value}`)
            .join("\n"),
          command: server.command ?? "",
          argsText: (server.args ?? []).join("\n"),
          cwd: server.cwd ?? "",
          envText: Object.entries(server.env ?? {})
            .map(([key, value]) => `${key}=${value}`)
            .join("\n"),
        },
        server.id,
      );
    },
    [openMcpEditor],
  );

  const toggleSavedMcp = useCallback(
    (server: McpServerConfig) => {
      syncStoredMcpServers(
        mcpServers.map((item) => (item.id === server.id ? { ...item, enabled: !item.enabled } : item)),
      );
    },
    [mcpServers, syncStoredMcpServers],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setMcpModalIndex is a stable useState setter from useMcpEditor hook
  const deleteSavedMcp = useCallback(
    (server: McpServerConfig) => {
      syncStoredMcpServers(mcpServers.filter((item) => item.id !== server.id));
      setMcpModalIndex((idx) => Math.max(0, Math.min(idx, Math.max(0, mcpRows.length - 2))));
    },
    [mcpRows.length, mcpServers, syncStoredMcpServers],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: all setters are stable useState setters from useAgentEditor hook
  const openAgentsModal = useCallback(() => {
    setSubAgents(loadValidSubAgents());
    setAgentsSearchQuery("");
    setAgentsModalIndex(0);
    setEditingSubagent(null);
    setAgentsEditorError(null);
    setShowAgentsEditor(false);
    setShowAgentsModal(true);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: all setters are stable useState setters from useAgentEditor hook
  const openScheduleModal = useCallback(() => {
    void agent
      .listSchedules()
      .then((latest) => {
        setSchedules(latest);
        setScheduleSearchQuery("");
        setScheduleModalIndex(0);
        setShowScheduleModal(true);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        setMessages((prev) => [...prev, buildAssistantEntry(`Failed to load schedules: ${message}`)]);
      });
  }, [agent]);
  return {
    snapshotMcpEditorDraft,
    openAgentsModal,
    openMcpModal,
    openScheduleModal,
    deleteSavedMcp,
    editSavedMcp,
    openCatalogMcp,
    openMcpEditor,
    toggleSavedMcp,
  };
}
