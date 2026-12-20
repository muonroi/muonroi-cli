/**
 * One job: warm the always-on MCP servers in the background when an Agent starts, so the
 * first turn finds them pooled. Moved from the Agent constructor (orchestrator.ts, Agent split
 * phase 4); the modules stay dynamically imported so starting an Agent does not load them.
 */

import { logger } from "../utils/logger.js";

export function prewarmAlwaysOnMcpServers(): void {
  // Pre-warm the always-on MCP servers in the BACKGROUND so they're pooled
  // before the first user turn. npx stdio servers (filesystem/memory)
  // cold-start >2.5s and would otherwise miss the first turn's build deadline
  // (shown as "MCP unavailable: ... still connecting — available next turn").
  // Empty-message smart-filter keeps only the baseline (drops browser/web
  // categories) so we don't speculatively spawn playwright/tavily. Fire-and-
  // forget; the pool handles errors and the per-turn acquire still connects on
  // demand if this is skipped.
  void (async () => {
    try {
      const [{ warmMcpClients }, { loadMcpServers }, { filterMcpServersByMessage }] = await Promise.all([
        import("./client-pool.js"),
        import("../utils/settings.js"),
        import("./smart-filter.js"),
      ]);
      warmMcpClients(filterMcpServersByMessage(loadMcpServers(), ""));
    } catch (err) {
      logger.error("orchestrator", "MCP pre-warm skipped", { error: err });
    }
  })();
}
