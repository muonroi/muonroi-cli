import type { ToolSet } from "ai";
import { getDefaultEEClient } from "../ee/intercept.js";
import { emitMatches } from "../ee/render.js";
import { ownsSessionCostFor } from "../orchestrator/session-cost.js";
import { addRunSpend, statusBarStore } from "../state/status-bar-store.js";
import { recordUsageEvent } from "../storage/index.js";
import { appendCostLog } from "../usage/cost-log.js";
import { noticeFirstUnpricedSpend } from "../usage/unpriced-notice.js";
import { appendDiagnostic, logger } from "../utils/logger.js";
import { councilCallCostUsd, isCouncilCallUnpriced } from "./cost.js";
import type { ToolTraceEmitter } from "./types.js";

// The legacy environment variable only enables metadata capture. Never persist model output.
interface DebugCallRecord {
  kind: "generate" | "debate" | "research";
  modelId: string;
  resolvedModelId?: string;
  provider?: string;
  systemChars: number;
  promptChars: number;
  maxTokens?: number;
  durationMs: number;
  ok: boolean;
  textChars: number;
  reasoningChars?: number;
  finishReason?: string;
  toolCallCount?: number;
  toolNames?: string[];
  usage?: unknown;
  error?: string;
}

export function writeDebugRecord({ usage, ...rec }: DebugCallRecord): void {
  if (!process.env.MUONROI_COUNCIL_DEBUG_LOG) return;
  appendDiagnostic("debug", "council.llm", "Council call", { ...rec, usage: usage && extractUsage(usage) });
}

// ── Tool trace helpers (CQ-22) ────────────────────────────────────────────────

const TRACE_ARG_LIMIT = 2048;

function truncate(value: unknown): string {
  const s = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return s.length > TRACE_ARG_LIMIT ? `${s.slice(0, TRACE_ARG_LIMIT)}…[truncated]` : s;
}

export function emitToolTrace(toolName: string, args: unknown, result: unknown, persistTrace?: ToolTraceEmitter): void {
  if (!persistTrace) return;
  const traceText = `[Council Tool Trace] tool=${toolName} ` + `args=${truncate(args)} ` + `result=${truncate(result)}`;
  persistTrace(traceText);
}

/**
 * Maximum size (in characters) of any single tool result that we feed back to
 * the model between debate steps. Without this cap a single grep / web-fetch
 * can put 100s of KB into the next step's context, and with stepCountIs(4)
 * the per-call message stack inflates quadratically across rounds — the root
 * cause of "Request Entity Too Large" and 3M-token-against-1M-limit errors
 * we observed in real sessions.
 *
 * 8KB per tool result × 4 steps × N participants × rounds keeps the worst
 * case in the hundreds-of-KB range instead of the multi-MB range, while
 * preserving enough content for evidence-based debate.
 */
const TOOL_RESULT_CAP_CHARS = 8000;

function capToolResult(result: unknown): unknown {
  if (result == null) return result;
  if (typeof result === "string") {
    return result.length > TOOL_RESULT_CAP_CHARS
      ? result.slice(0, TOOL_RESULT_CAP_CHARS) +
          `\n…[truncated to ${TOOL_RESULT_CAP_CHARS} chars by council to protect context]`
      : result;
  }
  try {
    const serialized = JSON.stringify(result);
    if (serialized.length <= TOOL_RESULT_CAP_CHARS) return result;
    // Object too large — fall back to a string summary so the model still has
    // a usable, smaller payload instead of the raw blob.
    return {
      _truncated: true,
      _originalSize: serialized.length,
      preview: `${serialized.slice(0, TOOL_RESULT_CAP_CHARS)}…`,
    };
  } catch (err) {
    // Unserializable result (cycle, BigInt): pass it through uncapped.
    logger.debug("orchestrator", "council tool-result cap: serialize failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return result;
  }
}

/**
 * Wrap each tool in the set with EE PreToolUse intercept check AND cap the
 * result size that flows back into the LLM between steps. Both behaviors are
 * applied for every debate-time tool call.
 */
export function wrapToolsWithEeCheck(tools: ToolSet, tenantId: string): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (!tool || typeof (tool as { execute?: unknown }).execute !== "function") {
      wrapped[name] = tool;
      continue;
    }
    wrapped[name] = {
      ...tool,
      execute: async (args: unknown, opts: unknown) => {
        // Fire EE PreToolUse intercept (non-blocking, fail-open)
        try {
          const client = getDefaultEEClient();
          const resp = await client.intercept({
            toolName: name,
            toolInput: args,
            cwd: process.cwd(),
            tenantId,
            scope: { kind: "global" },
          });
          emitMatches(resp?.matches);
        } catch (err) {
          // Fail-open — the tool must execute regardless of the EE intercept.
          logger.debug("ee", "council EE PreToolUse intercept failed", {
            tool: name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        const raw = await (tool as { execute: (args: unknown, opts: unknown) => unknown }).execute(args, opts);
        return capToolResult(raw);
      },
    };
  }
  return wrapped;
}

/**
 * Extract token counts from an AI SDK `generateText` result.usage object.
 * Defensive — different providers expose slightly different field names.
 */
function extractUsage(raw: unknown): { inputTokens: number; outputTokens: number; cachedInputTokens: number } {
  const u = (raw ?? {}) as Record<string, unknown>;
  const details = (u.inputTokenDetails ?? {}) as Record<string, unknown>;
  const rawNested = (u.raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(u.inputTokens) || num(u.promptTokens),
    outputTokens: num(u.outputTokens) || num(u.completionTokens),
    cachedInputTokens:
      num(u.cachedInputTokens) || num(details.cacheReadTokens) || num(rawNested.prompt_cache_hit_tokens),
  };
}

/**
 * Best-effort cost-log append for council LLM calls. Failures are swallowed.
 * Returns the parsed usage so callers can forward it via an onUsage callback
 * (sprint-runner uses this to commit with real token counts, not chars/4).
 */
export function logCouncilCost(args: {
  callsite: string;
  role?: string;
  provider: string;
  modelId: string;
  rawUsage: unknown;
  systemChars: number;
  promptChars: number;
  durationMs: number;
  stepCount?: number;
}): { inputTokens: number; outputTokens: number; cachedInputTokens: number } {
  const usage = extractUsage(args.rawUsage);
  appendCostLog({
    ts: Date.now() - args.durationMs,
    provider: args.provider,
    model: args.modelId,
    // FC3 — the SAME catalog formula as the per-council record and the StatusBar
    // mirror (cached input at the cached rate). projectCostUSD ignored cache reads
    // and read a second price table, so the log over-priced every cached call.
    estimatedUsd: councilCallCostUsd(args.modelId, usage),
    callsite: args.callsite,
    role: args.role,
    phase: "council",
    systemChars: args.systemChars,
    promptChars: args.promptChars,
    actualInputTokens: usage.inputTokens,
    actualOutputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    stepCount: args.stepCount,
    durationMs: args.durationMs,
  }).catch((err: unknown) => {
    logger.warn("storage", "council cost-log append failed", {
      provider: args.provider,
      model: args.modelId,
      callsite: args.callsite,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return usage;
}

/**
 * Record a council LLM call into the `usage_events` table with source="council".
 *
 * This is the SINGLE source of truth for council usage accounting: it fires from
 * inside every council generate/debate/research call so ALL council entry points
 * (the /council slash path, auto-council, and every /ideal phase — clarifier,
 * research, generate, sprint) land in usage_events. Before this existed, only
 * the loop-driver's `runDebate` call site externally wrapped usage recording, so
 * `runCouncilV2` (/council + auto-council) and the non-debate /ideal phases never
 * recorded — their token cost was invisible to session totals, the StatusBar,
 * `usage forensics`, and the cost caps (root cause of session f24c28b6dcb3:
 * council ran but produced 0 source="council" usage_events).
 *
 * Best-effort: a null sessionId (no chat session FK) or a DB failure must never
 * break the council run, but per the No-Silent-Catch rule we log the failure.
 */
export function recordCouncilUsage(
  sessionId: string | undefined,
  modelId: string,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
): void {
  if (!sessionId) return;
  try {
    recordUsageEvent(sessionId, "council", modelId, {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cachedInputTokens,
    });

    // Mirror council billing into the live StatusBar so cache-hit% / tokens /
    // cost reflect the WHOLE session (council calls have ~0 cache; excluding
    // them overstated the message-only cache ratio — session f24c28b6dcb3).
    // ONLY the five cumulative billing counters — NEVER ctx_tokens/ctx_pct/
    // model/provider, which describe the current MAIN-conversation call and
    // would be clobbered by a small council sub-call.
    const totalInput = usage.inputTokens;
    const output = usage.outputTokens;
    const cacheRead = usage.cachedInputTokens;
    // FC3 — the one catalog price formula, shared with the per-council cost record.
    const turnCostUsd = councilCallCostUsd(modelId, usage);
    const prev = statusBarStore.getState();
    const unpriced = isCouncilCallUnpriced(modelId);
    noticeFirstUnpricedSpend(prev.spend_unknown, unpriced, modelId);
    statusBarStore.setState({
      in_tokens: prev.in_tokens + totalInput,
      out_tokens: prev.out_tokens + output,
      cache_read_tokens: (prev.cache_read_tokens ?? 0) + cacheRead,
      // Session total only when this council bills the primary agent's session.
      ...addRunSpend(prev, turnCostUsd, ownsSessionCostFor(sessionId), unpriced),
    });
  } catch (err) {
    logger.error("storage", "recordUsageEvent(council) failed — token cost not accounted", {
      sessionId,
      modelId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
