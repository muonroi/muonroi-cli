// worker-mcp-grant.ts — one job: merge the MCP tools a worker is granted into its tool set. Awaits
// the configured servers (exact grants are critical: a missing one fails setup before the model is
// called), keeps native tool objects out of the MCP side, filters by the grant, and re-wraps the
// merge through the worker's cumulative cap so MCP output counts against the same budget. Moved
// from StreamRunner.setup; never imports stream-runner.ts.

import type { Tool, ToolSet } from "ai";
import { acquireMcpTools } from "../mcp/client-pool";
import { mcpToolPrefix } from "../mcp/runtime.js";
import { captureToolSchemas } from "../providers/patch-zod-schema.js";
import type { TaskRequest } from "../types/index";
import { openUrl } from "../utils/open-url.js";
import { loadMcpServers } from "../utils/settings";
import { filterExecutionTools } from "./orchestration-policy.js";
import type { wrapToolSetWithCap } from "./sub-agent-cap.js";

/** The merged tool set, the bundle's close, and the activity text when a server is unavailable. */
export async function mergeWorkerMcpTools(
  request: TaskRequest,
  {
    childBaseTools,
    originalNativeObjects,
    subAgentCap,
    captureTools,
    onActivity,
  }: {
    childBaseTools: ToolSet;
    originalNativeObjects: Set<Tool>;
    subAgentCap: ReturnType<typeof wrapToolSetWithCap>;
    captureTools: (tools: ToolSet) => ToolSet;
    onActivity?: (detail: string) => void;
  },
): Promise<{ childTools: ToolSet; closeMcp: () => Promise<void>; lastActivity: string | undefined }> {
  let lastActivity: string | undefined;
  const mcpServers = loadMcpServers();
  // Detached workers cannot pick up a cold required server on a later turn.
  const criticalServerIds = mcpServers
    .filter(
      (server) =>
        server.enabled && request.allowedMcpTools?.some((name) => name.startsWith(`${mcpToolPrefix(server)}__`)),
    )
    .map((server) => server.id);
  const mcpBundle = await acquireMcpTools(mcpServers, {
    criticalServerIds,
    onOAuthRequired: (_serverId, url) => {
      // Server-supplied URL is untrusted — openUrl validates the scheme
      // and spawns via execFile (no shell), closing the command-injection
      // vector the old exec() opener had.
      openUrl(url);
    },
  });
  const closeMcp = mcpBundle.close;
  // Re-wrap merged tools through the same cumulative-cap state so MCP
  // tools (which aren't part of childBaseTools) also count against and
  // honor the sub-agent budget.
  const mcpCandidates = Object.fromEntries(
    Object.entries(mcpBundle.tools).filter(([, tool]) => !originalNativeObjects.has(tool)),
  );
  const missing = (request.allowedMcpTools ?? []).filter((name) => !mcpCandidates[name]);
  if (missing.length)
    throw new Error(
      `required_capability_unavailable: ${missing.join(", ")}. Worker model was not called; required capability initialization did not complete. ${mcpBundle.errors.join(" | ").replaceAll(" — available next turn", "")}`,
    );
  const permitted = filterExecutionTools(
    { ...childBaseTools, ...mcpCandidates },
    childBaseTools,
    "worker",
    request.allowedMcpTools,
  );
  const permittedMcp = Object.fromEntries(
    Object.entries(permitted).filter(([name, tool]) => mcpBundle.tools[name] === tool),
  );
  const childTools = subAgentCap.rewrap({ ...permitted, ...captureTools(permittedMcp) });
  captureToolSchemas(childTools);
  if (mcpBundle.errors.length > 0) {
    lastActivity = `MCP unavailable: ${mcpBundle.errors.join(" | ")}`;
    onActivity?.(lastActivity);
  }
  return { childTools, closeMcp, lastActivity };
}
