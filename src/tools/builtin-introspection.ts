/**
 * One job: let the agent inspect its own capabilities — list_mcp_servers,
 * list_tools, describe_tool — against the tool set it was actually shown
 * (the published live set, a child's own set, or a scoped worker's filter).
 */

import { dynamicTool, jsonSchema, type Tool, type ToolSet } from "ai";
import { MCP_FULL_INPUT_SCHEMA } from "../mcp/full-schema.js";
import { loadMcpServers } from "../utils/settings.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { filterScopedWorkerTools } from "./worker-write-scope.js";

/**
 * The tool set the model was actually shown this turn - builtins PLUS the MCP
 * tools merged in downstream by the tool engine.
 *
 * `list_tools` and `describe_tool` close over `createBuiltinTools`' local
 * `tools` object, which is built BEFORE any MCP server is connected and is
 * replaced (not mutated) by the engine's `{...rawToolSet, ...mcpTools}` merge.
 * So both tools were structurally blind to every `mcp_*` tool. Measured in the
 * 2026-09-08 graduation session: `list_tools({category:"mcp"})` returned
 * `{"mcp_count":0,"mcp":[]}` in a run where 21 `mcp_muonroi-harness__*` tools
 * were live and the very next call to one of them succeeded - and
 * `describe_tool`, whose own description advertises
 * `name='mcp_context7__something'`, would have answered "Tool not found".
 *
 * Single-orchestrator-at-a-time holds (see the EE render-sink note in
 * src/index.ts), so one slot is enough: the engine publishes the assembled set
 * for the call it is about to make, and that is the set the model can ask about.
 */
let liveToolSet: ToolSet | null = null;

/** Publish the fully-assembled tool set for `list_tools` / `describe_tool`. */
export function setLiveToolSet(next: ToolSet | null): void {
  liveToolSet = next;
}

export function buildListMcpServersTool(): Tool {
  return dynamicTool({
    description:
      "List every MCP server in the current user config (enabled or not). Returns id, label, enabled, transport, endpoint, and recommended_native (if any). " +
      "Use this to discover exactly what MCPs you have right now. For each MCP, see if there is a preferred native replacement (e.g. fetch_url instead of legacy fetch). " +
      "Memory, playwright, figma removed from defaults. Only enabled servers contribute tools this turn.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
    execute: async () => {
      const servers = loadMcpServers();

      // Native replacement recommendations (helps agent choose better tools)
      const RECOMMENDATIONS: Record<string, string | null> = {
        fetch: "Prefer native fetch_url (faster, always available, no external spawn).",
        tavily: "Prefer native web_search (direct Tavily API call, same results).",
        context7: "Consider keeping for library docs, or cache important docs into Experience Engine for offline use.",
        "muonroi-docs": null, // already our own controlled service
        playwright: "Use for full browser interaction/screenshots only; fetch_url sufficient for most content needs.",
        memory: "Use native ee_query / ee_write (Experience Engine) instead.",
        figma: "Add manually only if needed; no native equivalent yet.",
      };

      const summary = servers.map((s) => {
        const rec = RECOMMENDATIONS[s.id] ?? null;
        return {
          id: s.id,
          label: s.label,
          enabled: s.enabled,
          transport: s.transport,
          endpoint: s.url || (s.command ? `${s.command} ${(s.args || []).join(" ")}` : undefined),
          recommended_native: rec,
        };
      });

      return JSON.stringify({ count: summary.length, servers: summary }, null, 2);
    },
  });
}

export function buildListToolsTool(ctx: BuiltinToolContext): Tool {
  const { opts, tools, boundWriteScope } = ctx;
  return dynamicTool({
    description:
      "Compact grouped summary of every tool available this turn. " +
      "native = always-on builtins (fetch_url, web_search, bash, read_file, grep, ee_query, list_mcp_servers, list_tools, ...). " +
      "mcp = tools from your enabled MCP servers (prefixed mcp_<server-id>__). " +
      "Each line: name + short description (tells you purpose and rough usage). " +
      "Call list_mcp_servers() to see your MCP sources, then this to see concrete tools + how to use them. Full parameter schemas are in the system tool list this turn.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["all", "native", "mcp"],
          description: "Optional filter.",
        },
      },
      additionalProperties: false,
    }),
    execute: async (input: any) => {
      const cat = (input?.category as string) || "all";
      const grouped: { native: string[]; mcp: string[] } = { native: [], mcp: [] };

      const visible =
        opts?.getToolSet?.() ?? (boundWriteScope ? filterScopedWorkerTools(tools, tools) : (liveToolSet ?? tools));
      for (const [name, tool] of Object.entries(visible)) {
        const t = tool as { description?: string };
        const shortDesc = (t.description || "").split("\n")[0].slice(0, 140);
        const entry = `${name}: ${shortDesc}`;
        if (name.startsWith("mcp_")) {
          if (cat === "all" || cat === "mcp") grouped.mcp.push(entry);
        } else {
          if (cat === "all" || cat === "native") grouped.native.push(entry);
        }
      }

      grouped.native.sort();
      grouped.mcp.sort();

      return JSON.stringify(
        {
          total: Object.keys(visible).length,
          native_count: grouped.native.length,
          mcp_count: grouped.mcp.length,
          ...grouped,
          note: "Native tools are always preferred. MCP tools only from servers where enabled=true (see list_mcp_servers).",
        },
        null,
        2,
      );
    },
  });
}

export function buildDescribeToolTool(ctx: BuiltinToolContext): Tool {
  const { opts, tools, boundWriteScope } = ctx;
  return dynamicTool({
    description:
      "Get detailed usage information for a specific tool by name. Returns description, full input schema (parameters), and a short usage example or note. " +
      "Call this when you need precise 'how to use' details for a tool (e.g. describe_tool with name='fetch_url' or name='mcp_context7__something'). " +
      "This complements list_tools and list_mcp_servers.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Exact tool name (e.g. 'fetch_url', 'web_search', 'mcp_context7__search' or any from list_tools)",
        },
      },
      required: ["name"],
      additionalProperties: false,
    }),
    execute: async (input: any) => {
      const name = typeof input?.name === "string" ? input.name.trim() : "";
      if (!name) return "ERROR: name is required";

      const tool = (
        (opts?.getToolSet?.() ??
          (boundWriteScope ? filterScopedWorkerTools(tools, tools) : (liveToolSet ?? tools))) as any
      )[name];
      if (!tool) {
        return JSON.stringify(
          {
            name,
            error: "Tool not found in current tool set. Use list_tools to see available names.",
          },
          null,
          2,
        );
      }

      const t = tool as { description?: string; inputSchema?: unknown; [MCP_FULL_INPUT_SCHEMA]?: unknown };
      // MCP tools ship a permissive placeholder schema to the model (Phase M1
      // lazy schema loading, src/mcp/runtime.ts). Serving that placeholder here
      // made describe_tool useless for exactly the tools it exists for: a model
      // asking "what are this MCP tool's parameters?" got `{properties:{}}` and
      // then guessed. Prefer the real schema the MCP server advertised.
      const schema = t[MCP_FULL_INPUT_SCHEMA] || t.inputSchema || (tool as any).parameters || null;

      // Provide a minimal example note for common tools
      const examples: Record<string, string> = {
        fetch_url: 'Example: {"url": "https://example.com/docs", "format": "markdown"}',
        web_search: 'Example: {"query": "muonroi building block best practices", "maxResults": 5}',
        list_mcp_servers: "Call with no args: {}",
        list_tools: 'Example: {"category": "native"}',
      };

      return JSON.stringify(
        {
          name,
          description: t.description,
          inputSchema: schema,
          example: examples[name] || "See inputSchema above. Call with correct parameters.",
          note: "Use the exact parameters from inputSchema when calling this tool.",
        },
        null,
        2,
      );
    },
  });
}
