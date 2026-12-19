/**
 * One job: what an orchestrator may hand a worker — worker_models (cheaper
 * dispatchable models, paged) and worker_capabilities (grantable MCP tools).
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { filterExecutionTools, workerModelInventory } from "../orchestrator/orchestration-policy.js";
import { loadMcpServers } from "../utils/settings.js";
import type { ToolRegistryOpts } from "./builtin-types.js";
import { WORKER_ISOLATION_CAPABILITIES } from "./worker-write-scope.js";

export function buildWorkerModelsTool(opts: ToolRegistryOpts): Tool {
  return dynamicTool({
    description:
      "List the enabled authenticated tool/text worker models main may dispatch (only models cheaper than main: lower tier, no higher price), with provider, tier, description, price and supported effort. Main chooses per task; no automatic router selection.",
    inputSchema: jsonSchema({ type: "object", properties: { offset: { type: "integer", minimum: 0 } } }),
    execute: async (input: any) => {
      const models = await workerModelInventory(opts.credentialedProvider, opts.orchestratorModelId);
      const offset = Number.isSafeInteger(input?.offset) && input.offset > 0 ? input.offset : 0;
      return {
        models: models.slice(offset, offset + 30),
        total: models.length,
        ...(offset + 30 < models.length ? { nextOffset: offset + 30 } : {}),
      };
    },
  });
}

export function buildWorkerCapabilitiesTool(): Tool {
  return dynamicTool({
    description:
      "List exact connected MCP capability names and descriptions main may explicitly grant to a worker. This does not execute them or grant orchestration tools.",
    inputSchema: jsonSchema({ type: "object", properties: { offset: { type: "integer", minimum: 0 } } }),
    execute: async (input: any) => {
      const { acquireMcpTools } = await import("../mcp/client-pool.js");
      const bundle = await acquireMcpTools(loadMcpServers());
      try {
        const capabilities = filterExecutionTools(bundle.tools, {}, "worker", Object.keys(bundle.tools));
        const entries = Object.entries(capabilities);
        const offset = Number.isSafeInteger(input?.offset) && input.offset > 0 ? input.offset : 0;
        return {
          isolation: WORKER_ISOLATION_CAPABILITIES,
          capabilities: entries
            .slice(offset, offset + 30)
            .map(([name, value]) => ({ name, description: value.description?.slice(0, 500) })),
          total: entries.length,
          ...(offset + 30 < entries.length ? { nextOffset: offset + 30 } : {}),
          errors: bundle.errors,
          needsKey: bundle.needsKey,
          readiness:
            "Connected inventory only; execution readiness is established by actual tool calls. Use integration_status for recent observed checks.",
          note: "Exact grants permit these capabilities for a general worker. Read-only explore/review jobs do not receive arbitrary MCP tools.",
        };
      } finally {
        await bundle.close();
      }
    },
  });
}
