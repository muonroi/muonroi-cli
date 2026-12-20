/**
 * One job: the ee_query tool — Experience Engine recall, scope/projects/health
 * actions, and local-first rehydration of compaction-elided tool artifacts.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { displayedRecallEntries } from "../ee/native-context.js";
import type { TaskContext } from "../orchestrator/task-context.js";
import { logger } from "../utils/logger.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { truncateOutput } from "./builtin-output.js";

// ee_query routing: tool-artifact rehydration ("tool-artifact id=<id>" / "full
// tool result id=<id>") is an exact-lookup of a persisted elided output and
// must stay on /api/search (raw single-collection vector lookup). Every other
// query is general recall → /api/recall (recallMode: 3 collections, raw cosine,
// integrity gates, records a surface for exp-feedback). Splitting on intent
// keeps the rehydration contract intact while upgrading recall to the fixed,
// feedback-closing pipeline.
export function isToolArtifactQuery(query: string): boolean {
  return /\b(?:tool-artifact|full tool result)\b/i.test(query) && /\bid\s*=/i.test(query);
}

export function buildEeQueryTool(ctx: BuiltinToolContext): Tool {
  const { bash, opts, taskContext } = ctx;
  // Read-only modes also need recall and retrieval for their own compacted evidence.
  // ee_query — semantic recall over the Experience Engine brain. This is the
  // in-CLI counterpart of the MCP `ee.query` tool (src/mcp/ee-tools.ts):
  // without it, the Agent Operating Contract + checkpoint reminders instruct
  // the agent to "Use ee_query tool with 'tool-artifact id=XXX'" to rehydrate
  // compaction-elided tool outputs, but the in-CLI agent had no such tool in
  // its loop (session d95113d3be09: the anti-mù rehydrate path was a dead
  // reference). Exact artifact recovery is local only; semantic remote recall
  // cannot prove that a lesson is the requested tool result.
  // Routing (tool-artifact lookup vs /api/recall) and scope (task/shell cwd,
  // strict proof) are host-resolved, so the description names inputs only.
  return dynamicTool({
    description:
      "Recall lessons and task checkpoints from the Experience Engine; hits carry `[id col]` handles for ee_feedback. " +
      "Scope defaults to this repo; pass cwd or project for another. action: recall, projects, scope, reset, health.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        action: { type: "string", enum: ["recall", "scope", "projects", "reset", "health"] },
        query: { type: "string" },
        project: { type: "string" },
        cwd: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        maxChars: { type: "number" },
      },
    }),
    execute: async (input: any) => {
      taskContext.alignCwd(bash.getCwd());
      const action = input?.action ?? "recall";
      if (action === "health") {
        // Former standalone ee_health (25 calls lifetime, none after 2026-10-19):
        // on demand here instead of a tool schema sent on every step.
        try {
          const { healthEE } = await import("../ee/search.js");
          return JSON.stringify({
            ...(await healthEE()),
            scope: taskContext.ee.scope(),
            lastRecall: taskContext.ee.lastRecall,
            note: "Health 200 proves reachability only, not recall readiness.",
          });
        } catch (e) {
          logger.file("warn", "ee", "Native EE health failed", { error: e instanceof Error ? e.message : String(e) });
          return `ERROR ee_unavailable: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
      if (action === "scope")
        return JSON.stringify({ scope: taskContext.ee.scope(), lastRecall: taskContext.ee.lastRecall });
      if (action === "reset") {
        taskContext.ee.reset();
        return taskContext.ee.receipt();
      }
      if (action === "projects") {
        const { listEEProjects } = await import("../ee/search.js");
        return JSON.stringify(await listEEProjects(input?.offset));
      }
      if (action !== "recall") return "ERROR: action must be recall, scope, projects, reset or health";
      const query = typeof input?.query === "string" ? input.query.trim() : "";
      if (!query) {
        return 'ERROR: ee_query requires a non-empty "query" string (e.g. {"query":"tool-artifact id=abc123"}).';
      }
      try {
        if (isToolArtifactQuery(query)) {
          // Local-first (anti-mù durability): the compactor records each elided
          // output in-process by toolCallId. For an exact "tool-artifact id=X"
          // lookup this is the authoritative full content for THIS session and
          // works even when EE is down — the failure window long sessions hit.
          const { findArtifactByQuery, findArtifactByHint, findArtifactOnDisk } = await import(
            "../ee/artifact-cache.js"
          );
          // Lived-experience telemetry: record where the rehydrate came from so
          // a "cảm nhận trong CLI" question (and the measure-first instrumentation)
          // sees cache vs disk vs ee vs needed-but-unavailable.
          const { recordRehydration } = await import("../orchestrator/session-experience.js");
          const mem = findArtifactByQuery(query);
          const local = mem ?? (await findArtifactOnDisk(query));
          if (local) {
            const src = mem ? "in-session cache" : "local disk cache";
            recordRehydration(mem ? "cache" : "disk");
            return truncateOutput(
              `[tool-artifact id=${local.toolCallId} tool=${local.toolName} — rehydrated from ${src}]\n${local.content}`,
            );
          }
          // B (cheap-model anti-mù) — the exact id missed locally. Cheap models
          // often pass FILE PATHS instead of the opaque toolCallId, which
          // extractArtifactId can't parse. Try a path match against the local
          // cache before the EE round-trip so a botched id still recovers.
          const fuzzy = findArtifactByHint(query);
          if (fuzzy) {
            recordRehydration("cache");
            return truncateOutput(
              `[tool-artifact id=${fuzzy.toolCallId} tool=${fuzzy.toolName} — rehydrated by path match; your id was malformed (pass the exact id from the "[… elided id=X …]" stub next time)]\n${fuzzy.content}`,
            );
          }
          // Semantic lesson search cannot establish an exact artifact identity.
          recordRehydration("unavailable");
          return "[tool-artifact — not found in local evidence] For a worker result use delegation_read({id: jobId, toolCallId, resultVersion}). A resultVersion or digest is not a toolCallId. Semantic EE lessons are not substitutes for tool results.";
        }
        // General recall → /api/recall (recallMode, [id col] index + surface).
        const { recallEE, formatRecallForAgent } = await import("../ee/search.js");
        let request: ReturnType<TaskContext["ee"]["request"]>;
        try {
          request = taskContext.ee.request(input ?? {});
        } catch (error) {
          logger.file("warn", "ee", "Invalid native recall scope", {
            error: error instanceof Error ? error.message : String(error),
            // The rejected values (a project slug / a path, not secrets) make the warn diagnosable.
            ...(input?.project !== undefined ? { project: String(input.project).slice(0, 80) } : {}),
            ...(input?.cwd !== undefined ? { cwd: String(input.cwd).slice(0, 80) } : {}),
          });
          return `ERROR invalid_scope: ${error instanceof Error ? error.message : String(error)}`;
        }
        const resp = await recallEE(query, {
          cwd: request.cwd,
          strictProject: true,
          sourceSession: opts?.sessionId,
          project: request.project,
        });
        if (resp === null) {
          taskContext.ee.complete(request, null, []);
          return "[ee_unavailable] The configured EE recall request returned no usable response. See file diagnostics for transport/timeout/configuration details. Continue using repository evidence; local tool artifacts remain available.";
        }
        const formatted = truncateOutput(
          formatRecallForAgent(resp, {
            query,
            ...(typeof input?.maxChars === "number" ? { maxChars: input.maxChars } : {}),
          }),
        );
        const visibleEntries = displayedRecallEntries(resp.entries, formatted);
        const receipt = taskContext.ee.complete(request, resp, visibleEntries);
        // Record recalled entries as pending feedback debt in the same in-process
        // ledger the native ee_feedback builtin clears, so an in-CLI active recall
        // accrues a verdict obligation exactly like the external MCP ee.query does
        // (mcp/ee-tools.ts). Layer 3 surfaces this debt as a reminder on the next
        // enriched turn; without it the in-CLI recall arm was write-only and
        // ee_feedback.clear() was a no-op.
        try {
          const { sessionRecallLedger, isRecallLedgerEnabled } = await import("../ee/recall-ledger.js");
          if (isRecallLedgerEnabled()) sessionRecallLedger.record(visibleEntries, query);
        } catch (err) {
          console.error(`[tools:ee_query] recall-ledger record failed: ${(err as Error)?.message}`);
        }
        // Compact ranked `[id col]` index, not a JSON dump — the recallMode text
        // is ~30k (wide net), so JSON.stringify wasted the budget on escaping.
        return receipt ? `${receipt}\n${formatted}` : formatted;
      } catch (err) {
        console.error(`[tools:ee_query] EE recall failed: ${(err as Error)?.message}`, {
          query: query.slice(0, 120),
          stack: (err as Error)?.stack?.split("\n").slice(0, 3),
        });
        return `[ee_unavailable] EE recall threw: ${(err as Error)?.message ?? String(err)}. Proceed without EE recall.`;
      }
    },
  });
}
