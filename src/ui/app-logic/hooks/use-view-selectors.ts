/**
 * hooks/use-view-selectors.ts — one job: derive the view model's read-only selectors from state: mode and
 * model info, context stats, the provider-filtered model list and its search, the slash-menu items and
 * match flag, and the MCP / sub-agent / schedule browser rows. Its memos keep their deps verbatim.
 * A contiguous run of useAppLogic's statements, called at the same spot; params keep their original names
 * so every deps array reads as before.
 */
import { MODES, type AgentMode, type ChatEntry } from "../../../types/index";
import { MODELS, getModelInfo, isLoading } from "../../../models/registry.js";
import { useMemo, useRef, type RefObject } from "react";
import { createContextStatsReader } from "../../utils/context-stats.js";
import type { ProviderId } from "../../../providers/types.js";
import { SLASH_MENU_ITEMS, filterSlashMenuItems } from "../../slash/menu-items.js";
import { buildMcpBrowseRows } from "../../mcp-modal";
import { POPULAR_MCP_CATALOG } from "../../../mcp/catalog";
import { MCP_REMOTE_FIELDS, MCP_STDIO_FIELDS } from "../../constants.js";
import { buildSubagentBrowseRows } from "../../agents-modal";
import { buildScheduleBrowseRows } from "../../schedule-modal";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { McpEditorDraft } from "../../mcp-modal-types.js";
import type { CustomSubagentConfig, McpServerConfig } from "../../../utils/settings-types.js";
import type { StoredSchedule } from "../../../tools/schedule.js";

export interface ViewSelectorsParams {
  agent: Agent;
  agentsSearchQuery: string;
  configuredProviders: ProviderId[];
  disabledProviders: ProviderId[];
  mcpEditorDraft: McpEditorDraft;
  mcpSearchQuery: string;
  mcpServers: McpServerConfig[];
  messages: ChatEntry[];
  mode: AgentMode;
  modeInfoRef: RefObject<{ id: AgentMode; label: string; color: string }>;
  model: string;
  modelSearchQuery: string;
  schedules: StoredSchedule[];
  scheduleSearchQuery: string;
  showSlashMenu: boolean;
  slashSearchQuery: string;
  streamContent: string;
  subAgents: CustomSubagentConfig[];
}

export function useViewSelectors(params: ViewSelectorsParams) {
  const {
    agent,
    agentsSearchQuery,
    configuredProviders,
    disabledProviders,
    mcpEditorDraft,
    mcpSearchQuery,
    mcpServers,
    messages,
    mode,
    modeInfoRef,
    model,
    modelSearchQuery,
    schedules,
    scheduleSearchQuery,
    showSlashMenu,
    slashSearchQuery,
    streamContent,
    subAgents,
  } = params;
  const modeInfo = MODES.find((m) => m.id === mode)!;
  modeInfoRef.current = modeInfo;
  const modelInfo = getModelInfo(model);
  // History stats (system prompt + full tokenization) only when the transcript,
  // mode, agent, model or window change; the live stream adds a cheap estimate.
  const contextStatsReaderRef = useRef<ReturnType<typeof createContextStatsReader> | null>(null);
  contextStatsReaderRef.current ??= createContextStatsReader();
  const contextStats = contextStatsReaderRef.current(
    agent,
    model,
    modelInfo?.contextWindow,
    [messages, mode],
    streamContent,
  );

  // UI Loading logic for dynamic models — restrict to providers that have API keys configured
  // and have not been explicitly disabled by the user. Catalog entries lacking a provider are
  // kept (defensive); models with an unknown provider are filtered out to avoid clutter.
  const activeProviders = useMemo(() => {
    const disabled = new Set(disabledProviders);
    return new Set(configuredProviders.filter((p) => !disabled.has(p)));
  }, [configuredProviders, disabledProviders]);

  const modelList = useMemo(() => {
    if (isLoading) return [];
    if (configuredProviders.length === 0) return MODELS; // boot-time fallback before async load
    return MODELS.filter((m) => !m.provider || activeProviders.has(m.provider as ProviderId));
  }, [activeProviders, configuredProviders.length]);

  const filteredModels = modelSearchQuery
    ? modelList.filter(
        (m) =>
          m.name.toLowerCase().includes(modelSearchQuery.toLowerCase()) ||
          m.id.toLowerCase().includes(modelSearchQuery.toLowerCase()),
      )
    : [...modelList];

  const filteredModelIds = filteredModels.map((m) => m.id);
  // Autocomplete shows the curated primary surface; a typed query widens the
  // ranked search to ALL items (see filterSlashMenuItems).
  const filteredSlashItems = filterSlashMenuItems(slashSearchQuery);
  const slashInputIsMatched = useMemo(() => {
    if (!showSlashMenu) return false;
    // Match the LEADING command token, not the whole query, so the composer
    // stays highlighted once the user types arguments after the command
    // (e.g. "/council thảo luận …" → first token "council" still matches).
    // Match against the full SLASH_MENU_ITEMS set (not filteredSlashItems,
    // which narrows to nothing once the query includes the free-text args).
    const firstToken = slashSearchQuery.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
    if (!firstToken) return false;
    return SLASH_MENU_ITEMS.some(
      (item) => item.id.toLowerCase() === firstToken || item.label.toLowerCase() === firstToken,
    );
  }, [showSlashMenu, slashSearchQuery]);
  const mcpRows = buildMcpBrowseRows(mcpServers, POPULAR_MCP_CATALOG, mcpSearchQuery);
  const mcpEditorFields = mcpEditorDraft.transport === "stdio" ? MCP_STDIO_FIELDS : MCP_REMOTE_FIELDS;
  const agentRows = useMemo(
    () => buildSubagentBrowseRows(subAgents, agentsSearchQuery),
    [subAgents, agentsSearchQuery],
  );
  const scheduleRows = useMemo(
    () => buildScheduleBrowseRows(schedules, scheduleSearchQuery),
    [schedules, scheduleSearchQuery],
  );
  return {
    modeInfo,
    modelInfo,
    contextStats,
    filteredModels,
    filteredModelIds,
    filteredSlashItems,
    slashInputIsMatched,
    mcpRows,
    mcpEditorFields,
    agentRows,
    scheduleRows,
  };
}
