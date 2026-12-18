import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet } from "ai";
import { Output, stepCountIs, streamText } from "ai";
import type { ZodType } from "zod";
import { getDefaultEEClient } from "../ee/intercept.js";
import { emitMatches } from "../ee/render.js";
import { getMcpKey } from "../mcp/mcp-keychain.js";
import type { McpToolBundle } from "../mcp/runtime.js";
import { buildMcpToolSet } from "../mcp/runtime.js";
import { isAuthenticationError, summarizeApiErrorForLog } from "../orchestrator/error-utils.js";
import { createNoProgressStopWhen } from "../orchestrator/no-progress-guard.js";
import { ownsSessionCostFor } from "../orchestrator/session-cost.js";
import { createStallWatchdog, STALL_ERROR_MESSAGE } from "../orchestrator/stall-watchdog.js";
import { applyAnthropicPromptCaching, isAnthropicPromptCachingModel } from "../orchestrator/subagent-compactor.js";
import { noteToolActivityProgress } from "../orchestrator/tool-activity.js";
import { combineAbortSignals } from "../orchestrator/tool-utils.js";
import { pingTurnProgress, startPeriodicTurnProgressPing } from "../orchestrator/turn-progress.js";
import { cacheAffinityHeadersEnabled, getProviderCapabilities, resolveTemperature } from "../providers/capabilities.js";
import { loadKeyForProvider, ProviderKeyMissingError } from "../providers/keychain.js";
import {
  buildTurnProviderOptions,
  createProviderFactoryAsync,
  detectProviderForModel,
  hasProviderFactory,
  type ResolvedModelRuntime,
  resolveMaxOutputTokensParam,
  resolveModelRuntime,
} from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import { wireDebug } from "../providers/wire-debug.js";
import { addRunSpend, statusBarStore } from "../state/status-bar-store.js";
import { recordUsageEvent } from "../storage/index.js";
import type { BashTool } from "../tools/bash.js";
import { createBuiltinTools as createTools } from "../tools/registry.js";
import type { AgentMode, CouncilStatusPhase, StreamChunk } from "../types/index.js";
import { appendCostLog } from "../usage/cost-log.js";
import { noticeFirstUnpricedSpend } from "../usage/unpriced-notice.js";
import { describeError } from "../utils/describe-error.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { appendDiagnostic, logger } from "../utils/logger.js";
import { getFirstTokenTimeoutMs, getProviderStallTimeoutMs, loadMcpServers } from "../utils/settings.js";
import { withVisibleRetry } from "../utils/visible-retry.js";
import { addCouncilCallCost, councilCallCostUsd, isCouncilCallUnpriced } from "./cost.js";
import { splitCouncilSystem } from "./council-brief.js";
import { beginCouncilCall, breadcrumb, setBreadcrumbSession } from "./crash-breadcrumb.js";
import { logCouncilInteraction } from "./interaction-sink.js";
import {
  blockModel,
  consumeBlockNotification,
  formatBlockedModelWarning,
  getBlockedModel,
  isModelBlocked as isModelBlockedInScope,
  isNonRetryableAuthFailure,
} from "./model-blocklist.js";
import { buildResearchSystemPrompt } from "./prompts.js";
import { stripThinkBlocks } from "./strip-think.js";
import type {
  CouncilGenerateDiagnostics,
  CouncilLLM,
  CouncilStats,
  GenerateDiagnosticsCallback,
  ToolTraceEmitter,
  UsageCallback,
} from "./types.js";

/**
 * Register a provider factory for a council sub-call, OAuth-aware.
 *
 * A council roster routes stances to providers the session itself never built,
 * so their factory must exist in the registry before `resolveModelRuntime` can
 * derive it from the model id.
 *
 * The council reachability gate (`isProviderReachable` in leader.ts) counts
 * OAuth-authenticated providers as usable (via `getConfiguredProviders`), so a
 * multi-provider roster can route a stance to an OAuth-only provider such as
 * xai/grok. `loadKeyForProvider` is API-key-only and throws
 * `ProviderKeyMissingError` for those — which previously surfaced as
 * "[Error: No API key found for provider 'xai'.]" on every call of that stance,
 * even though the provider was fully authenticated. Mirror the main
 * orchestrator path: fall back to `createProviderFactoryAsync`, which loads +
 * refreshes the stored OAuth bearer token. Only the expected missing-key case
 * is swallowed; unexpected errors propagate.
 */
async function ensureCouncilFactoryUnbounded(providerId: ProviderId): Promise<void> {
  // Keep the host's subscription/API selection and any bounded fallback latch.
  if (hasProviderFactory(providerId)) return;
  let apiKey: string | undefined;
  try {
    apiKey = await loadKeyForProvider(providerId);
  } catch (err) {
    if (!(err instanceof ProviderKeyMissingError)) throw err;
    // OAuth-only provider — createProviderFactoryAsync injects the bearer token.
  }
  // Note: when the caller (ensureCouncilFactory below) times this call out via
  // withDeadlineRace, THIS promise is not cancelled — it keeps running (see
  // withDeadlineRace's own doc in utils/llm-deadline.ts) and can still reach
  // `providerFactoryRegistry.set(providerId, factory)` (providers/runtime.ts
  // createProviderFactory) after the caller has already failed/moved on. That
  // write is a plain Map.set keyed by providerId and is idempotent — it just
  // overwrites the entry with a freshly-built factory for the same provider —
  // so a late write here changes no behavior and needs no cancellation.
  await createProviderFactoryAsync(providerId, apiKey ? { apiKey } : {});
}

/**
 * Wall-clock backstop for {@link ensureCouncilFactoryUnbounded}: credential
 * resolution (keychain read + `createProviderFactoryAsync`, which for an
 * OAuth-capable provider also does a token refresh network call gated by a
 * mutex) ran with NO bound at all — ahead of, and separate from, the deadline
 * signal `generate()`/`debate()`/`research()` combine further down via
 * `withTimeoutSignal`. A stuck refresh or a held mutex therefore hung the
 * ENTIRE call regardless of the caller's own deadline: e.g. the FLOW
 * complexity-assessor's `AbortSignal.timeout(PIL_GATE_DEADLINE_MS=2500)`
 * never even started ticking while this awaited.
 *
 * CONFIRMED live (session 697419024ec8, 2026-09-22): the assessor's leader
 * call (`stage=council`, model=step-3.7-flash, 656 est input tokens — a
 * small, ordinary prompt) took 64.5s wall clock end-to-end despite the
 * caller passing a 2500ms `AbortSignal.timeout`. That is consistent with
 * this credential-resolution gap consuming most of the time BEFORE the
 * caller's deadline signal was even combined — a small-prompt call has no
 * other plausible source of tens of seconds of latency. The sibling session
 * 1e9db4d68da0 hit the same phase and, instead of merely running long, never
 * returned at all: the top-level 120s turn watchdog fired with zero
 * interaction_logs / call_accounting rows anywhere in the pre-stream window.
 * `MUONROI_COUNCIL_FACTORY_TIMEOUT_MS` overrides; clamped 1s..60s.
 */
export function getCouncilFactoryDeadlineMs(): number {
  const raw = Number(process.env.MUONROI_COUNCIL_FACTORY_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 1_000 && raw <= 60_000) return raw;
  return 10_000;
}

export async function ensureCouncilFactory(providerId: ProviderId): Promise<void> {
  // Durable phase breadcrumb: distinguishes "credential resolution is slow/
  // hung" from "the actual model call is slow/hung" the next time this fires
  // — see the CONFIRMED evidence above. A `.start` with no matching `.end`
  // in `~/.muonroi-cli/council-breadcrumbs.jsonl` pins the hang to THIS gap.
  breadcrumb("pre-stream.ensureCouncilFactory.start", { providerId });
  try {
    await withDeadlineRace(
      () => ensureCouncilFactoryUnbounded(providerId),
      getCouncilFactoryDeadlineMs(),
      `ensureCouncilFactory(${providerId})`,
    );
  } finally {
    breadcrumb("pre-stream.ensureCouncilFactory.end", { providerId });
  }
}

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

function writeDebugRecord({ usage, ...rec }: DebugCallRecord): void {
  if (!process.env.MUONROI_COUNCIL_DEBUG_LOG) return;
  appendDiagnostic("debug", "council.llm", "Council call", { ...rec, usage: usage && extractUsage(usage) });
}

// ── Tool trace helpers (CQ-22) ────────────────────────────────────────────────

const TRACE_ARG_LIMIT = 2048;

function truncate(value: unknown): string {
  const s = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return s.length > TRACE_ARG_LIMIT ? `${s.slice(0, TRACE_ARG_LIMIT)}…[truncated]` : s;
}

function emitToolTrace(toolName: string, args: unknown, result: unknown, persistTrace?: ToolTraceEmitter): void {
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
function wrapToolsWithEeCheck(tools: ToolSet, tenantId: string): ToolSet {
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
function logCouncilCost(args: {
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

// ── Mock-LLM bypass (agent harness / E2E tests) ──────────────────────────────
//
// When `globalThis.__muonroiMockLlm` is set (injected by --mock-llm startup),
// council LLM calls are short-circuited through the mock fixture rather than
// hitting a real provider.  This mirrors the hook already present in
// src/providers/adapter.ts for the streaming path.

declare global {
  // biome-ignore lint/suspicious/noExplicitAny: intentionally untyped global
  var __muonroiMockLlm: any;
}

function getMockLlm(): { complete(req: { prompt: string }): Promise<{ text: string }> } | null {
  // biome-ignore lint/suspicious/noExplicitAny: intentionally untyped global access
  return (globalThis as any).__muonroiMockLlm ?? null;
}

/**
 * Per-LLM-call deadline. Without this, a stuck TCP connection to a provider
 * (e.g. api.deepseek.com going silent mid-stream) makes a single generateText
 * call hang forever. `runDebate` uses Promise.all per round so one stuck pair
 * freezes the whole round and the TUI shows "composing…" indefinitely.
 *
 * Range 60_000–1_800_000 ms. Default 300_000 (5 minutes) — generous enough
 * for reasoning models that take 2-3 min on long prompts, tight enough that
 * a truly dead socket fails fast and `debateWithRetry` can fall back.
 *
 * `0` = no wall-clock deadline, which is what an `/ideal` run gets (user
 * decision: no limits). That is safe here and ONLY here because the thing this
 * deadline was added for — "a stuck TCP connection … makes a single call hang
 * forever" — is covered by a guard that did not exist when it was written:
 * `collectStreamText` below arms `createStallWatchdog(getProviderStallTimeoutMs())`
 * (120s default) and re-arms it on EVERY chunk, reasoning-delta included, so a
 * dead socket still fails in ~2 minutes while a slow-but-alive reasoning model
 * is no longer cut at 5. A caller's own `abortSignal` (Esc/Ctrl-C) is unchanged.
 *
 * A read, not a module const: the `/ideal` switch is an AsyncLocalStorage scope,
 * so it can only be observed per call.
 */
export function councilLlmTimeoutMs(): number {
  if (isIdealRunUnlimited()) return 0;
  const raw = Number.parseInt(process.env.MUONROI_COUNCIL_LLM_TIMEOUT_MS ?? "", 10);
  if (Number.isFinite(raw) && raw >= 60_000 && raw <= 1_800_000) return raw;
  return 300_000;
}

/**
 * The caller-side race budget for a council call: the signal deadline plus a 5s
 * grace, so the SDK's own abort wins when it works. `0` in, `0` out — a disabled
 * deadline must not reappear as a 5-second one.
 */
function councilRaceDeadlineMs(base: number): number {
  return base > 0 ? base + 5_000 : 0;
}

// withTimeoutSignal + withDeadlineRace moved to ../utils/llm-deadline.js so all
// pre-flight LLM call sites (council, debate-planner, scope-ceiling) share one
// implementation. Imported at the top of this file.

/**
 * Run a single-shot LLM call over the STREAMING transport and collect the full
 * result, returning a `generateText`-shaped object ({ text, usage, finishReason,
 * reasoningText }).
 *
 * Why stream a one-shot generate? The OpenAI codex/oauth endpoint
 * (chatgpt.com/backend-api/codex/responses, used by gpt-5.*-codex subscription
 * auth) HARD-REJECTS non-streaming requests with 400 `{"detail":"Stream must be
 * set to true"}`. `generateText` issues a non-stream POST, so every council
 * sub-task that ran through it (leader round evaluation, clarify, spec
 * synthesis, running summary) failed on a codex session — surfacing to the user
 * as the opaque "Decision: evaluation unavailable" round card (diagnosed from
 * session 8191ecaee149: gpt-5.4-mini → codex/responses → "Stream must be set to
 * true"). The panel debate never hit this because it streams. Streaming is the
 * universal transport (every provider + the whole TUI already use it), so
 * collecting a streamed result fixes codex without special-casing it.
 *
 * A provider `error` part is re-thrown so the caller's retry / cross-provider
 * fallback treats it as a failure exactly as a thrown `generateText` did.
 *
 * Also used by `debate()` (the panel pair turns) with the tiny verification
 * toolset: pass `tools`/`stopWhen`/`prepareStep` and the collected `toolCalls`
 * (toolName + input + matched result) come back in the same shape the old
 * `generateText` result exposed. A debater on the codex/oauth endpoint hit the
 * exact same non-stream 400 as the eval path — streaming fixes it uniformly.
 */
/**
 * Spread for the `maxOutputTokens` param, omitted when the resolved runtime
 * rejects it. The ChatGPT Codex OAuth endpoint (chatgpt.com/backend-api/codex/
 * responses) 400s with `{"detail":"Unsupported parameter: max_output_tokens"}`
 * on EVERY council sub-call (clarify / debate / research) — every council
 * generate on a Codex-OAuth session was failing wholesale. Mirrors the
 * orchestrator + classify paths, which already gate this param via
 * `shouldDropParam`.
 *
 * This is the SINGLE choke-point for the council's output budget: all three
 * wire sites in this file (generate / debate / research) route through it, and
 * every product-loop `leader.generate({maxTokens})` adapter funnels into
 * `CouncilLLM.generate`. So `n` — whatever literal a caller passed — is a
 * *visible-output* budget here, and `resolveMaxOutputTokensParam` widens it to
 * the model's catalog-declared ceiling on a reasoning model, where `max_tokens`
 * is shared with the thinking block.
 *
 * That distinction is exactly what the old literals got wrong. `maxTokens:
 * 1024` at clarifier.ts (spec synthesis) burned all 1024 tokens inside
 * step-3.5-flash's thinking block — measured `finish_reason:"length"`, 0 chars
 * of content, 5134 chars of reasoning — so `stripThinkBlocks` returned `""`,
 * every candidate model reported `empty-completion`, and `/ideal` died at spec
 * synthesis. The `6144` literal below carries a comment describing the same
 * failure being papered over by raising the number; sizing from the catalog
 * replaces that guess.
 */
function maxOutSpread(runtime: ResolvedModelRuntime, n: number): { maxOutputTokens?: number } {
  return resolveMaxOutputTokensParam(runtime, n);
}

/**
 * F4 — prompt-cache seed for every council call of one model in one session:
 * `council:<sessionId>:<modelId>`. For an attached council the session id is the
 * council's run id (index.ts passes `runId: sessionId` to runDebate). A detached
 * council runs with `persistSession: false` and has NO session id: the host passes
 * its `cacheSessionId` (getPromptCacheSessionId()) as the seed instead — used for
 * the cache seed only, never for usage or interaction rows. One seed per model because a provider cache is per model.
 *
 * Measured (task-F4F5-report.md, real prompt builders + gpt-tokenizer): a
 * leader's evaluate r1→r2 share 2,494 prefix tokens and a member's follow-up
 * r2→r3 share 5,637 — but with resolve-time options no key reached the wire, so
 * councilprobe-3 read 0 cached tokens on every generate/debate call.
 *
 * Kill switch: `MUONROI_CACHE_AFFINITY=0` drops the council key entirely (no
 * body promptCacheKey, no affinity headers) — the same switch that turns off
 * header affinity for xai / opencode-go. No session → no seed (matches
 * `computePromptCacheKey(undefined)`).
 */
export function councilPromptCacheSeed(sessionId: string | undefined, modelId: string): string | undefined {
  if (!sessionId || !cacheAffinityHeadersEnabled()) return undefined;
  return `council:${sessionId}:${modelId}`;
}

/**
 * Resolve a council model and its per-call providerOptions through the same
 * per-turn path the main loop and workers use: `cacheSessionId` feeds the
 * provider-agnostic cacheAffinity headers, `buildTurnProviderOptions` the body
 * key (openai.promptCacheKey → OAuth `session-id`/`thread-id`). Resolve-time
 * factory defaults (e.g. OAuth `store:false`) stay underneath. A model with no
 * catalog provider keeps the resolve-time options (buildTurnProviderOptions
 * requires one; the council has always served such models).
 */
function resolveCouncilRuntime(
  modelId: string,
  sessionId: string | undefined,
  cacheSessionId?: string,
): { runtime: ResolvedModelRuntime; providerOptions: Record<string, unknown> | undefined } {
  // `sessionId` stays the attribution id (usage rows, scope tables); the cache
  // identity is separate because a detached council has no persisted session.
  const seed = councilPromptCacheSeed(cacheSessionId ?? sessionId, modelId);
  const runtime = resolveModelRuntime(modelId, {
    stage: "council",
    sessionId,
    ...(seed ? { cacheSessionId: seed } : {}),
  });
  const providerOptions =
    seed && runtime.modelInfo?.provider
      ? buildTurnProviderOptions(runtime, { sessionId: seed })
      : (runtime.providerOptions as Record<string, unknown> | undefined);
  return { runtime, providerOptions };
}

/**
 * Push-based stream liveness — module-level because the only readers
 * (`tracedAsync` wrappers in debate.ts) sit OUTSIDE the `CouncilLLM` interface
 * and cannot reach the in-flight `collectStreamText` any other way.
 *
 * Why it exists. `tracedAsync`'s 1s tick only materializes when the CONSUMER
 * pulls `.next()`; a round that awaits its pairs via `Promise.all` stops
 * pumping the tick generator, so `elapsedMs` FREEZES and a slow-but-alive run
 * is indistinguishable from a hung one (observed: tick frozen at 33142ms for
 * 8+ minutes while status was still "tick"). Token deltas are PUSHED here as
 * they arrive, so liveness survives any back-pressure on the generator.
 */
let councilStreamedCharsTotal = 0;
let councilLastDeltaAt = 0;

/** Record `chars` of streamed output (text OR reasoning) against the live window. */
export function noteCouncilStreamDelta(chars: number): void {
  if (chars <= 0) return;
  noteToolActivityProgress();
  councilStreamedCharsTotal += chars;
  councilLastDeltaAt = Date.now();
}

/**
 * Open a liveness window and return a reader for it.
 *
 * `streamedChars` counts only what streamed SINCE the window opened, and
 * `lastDeltaAgeMs` is measured from the window's own start until the first
 * delta lands — so a cold stall reads as an age growing from 0, never as a
 * bogus epoch-sized number. Reasoning-delta counts toward both: a reasoning
 * model emits reasoning tokens for minutes before any text, and that is
 * exactly the window an operator must not mistake for a hang.
 */
export function councilStreamLivenessReader(): () => { streamedChars: number; lastDeltaAgeMs: number } {
  const baseChars = councilStreamedCharsTotal;
  const windowStart = Date.now();
  return () => ({
    streamedChars: councilStreamedCharsTotal - baseChars,
    lastDeltaAgeMs: Date.now() - (councilLastDeltaAt > windowStart ? councilLastDeltaAt : windowStart),
  });
}

/**
 * R1 fix rounds 1-2 — a council system string → what `streamText` gets as
 * `system`. A builder-marked string (council-brief.ts COUNCIL_SYSTEM_BOUNDARY)
 * becomes one SystemModelMessage per part, but ONLY on a provider whose
 * capability `separateSystemMessages()` is true: the AI SDK sends each part as
 * its own `developer` item on the OpenAI Responses wire, and the ChatGPT
 * backend reuses cache at item boundaries (cache-exp Experiment 4, arm I: 4,864
 * cached vs 0 for the same tokens inside one item; probe 9 on b93e73a1). Every
 * other provider gets the parts joined back into ONE string with no marker —
 * the same text — as the main loop sends them.
 *
 * On an Anthropic model the LAST SHARED part (the one before the per-call
 * instructions: the rest of the brief, or panel_select's head) carries a cache
 * breakpoint at its end; Anthropic's lookback also finds an earlier, shorter
 * shared prefix (the head alone). An unmarked string is returned unchanged.
 */
function toCouncilSystemMessages(
  system: string,
  modelId: string | undefined,
  providerId: string | undefined,
): string | SystemModelMessage[] {
  const parts = splitCouncilSystem(system);
  if (parts.length < 2) return system;
  if (!providerId || !getProviderCapabilities(providerId).separateSystemMessages()) return parts.join("");
  const breakpointAt = modelId && isAnthropicPromptCachingModel(modelId) ? parts.length - 2 : -1;
  return parts.map((content, i) => ({
    role: "system" as const,
    content,
    ...(i === breakpointAt ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } } } : {}),
  }));
}

/**
 * Usage of a stream that finished (and was billed) but whose structured output
 * then failed schema validation, keyed by the thrown error. Lets
 * generateStructured record the failed attempt without changing collectStreamText's
 * return type or the error the caller sees.
 */
const billedUsageByError = new WeakMap<object, unknown>();

async function collectStreamText(args: {
  model: LanguageModel;
  /** Catalog id of `model`; gates the Anthropic cache breakpoints (applyAnthropicPromptCaching). */
  modelId?: string;
  /**
   * Provider of `model`; its `separateSystemMessages` capability decides whether
   * a marked council system string is sent as several system messages or as
   * one joined string. Absent → one joined string.
   */
  providerId?: string;
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
  providerOptions?: Record<string, unknown>;
  abortSignal?: AbortSignal;
  tools?: ToolSet;
  stopWhen?: ReturnType<typeof stepCountIs>;
  prepareStep?: (opts: { stepNumber: number; messages: readonly unknown[] }) => unknown;
  /** Called with the char length of every text/reasoning delta as it arrives. */
  onDelta?: (chars: number) => void;
  /** Host-only durable capture, awaited before advancing the stream. */
  onToolResult?: (result: import("./types.js").CouncilToolResult) => void | Promise<void>;
  /**
   * Structured-output spec (`Output.object({ schema })`). The request is still
   * a STREAM; the schema-validated object comes back as `output`.
   */
  output?: Output.Output<unknown, unknown, never>;
}): Promise<{
  text: string;
  usage?: unknown;
  finishReason?: string;
  reasoningText?: string;
  toolCalls: Array<{ toolName: string; input?: unknown; result?: unknown }>;
  output?: unknown;
}> {
  const hasTools = !!args.tools && Object.keys(args.tools).length > 0;
  // Time-to-next-chunk guard. The council had NO stall watchdog — every phase
  // relied solely on its flat wall-clock deadline (COUNCIL_LLM_TIMEOUT_MS, and
  // double that for research), so an upstream that accepts the connection and
  // never sends a chunk burned the ENTIRE deadline before degrading. Measured
  // live: a research call sat on a stalled gateway for 600.005s — ten minutes
  // of a debate's wall clock spent on a dead socket. The orchestrator's
  // streaming paths have had this guard since 2026-05-31 (stream-runner,
  // tool-engine, message-processor); council was the one streaming surface
  // that never got it. Re-armed on ANY chunk, so a slow-but-alive reasoning
  // model is never cut short; disabled with MUONROI_PROVIDER_STALL_TIMEOUT_MS=0.
  const stall = createStallWatchdog(getProviderStallTimeoutMs());
  // Anthropic caches nothing without a cache_control breakpoint. Two kinds here:
  //  1. Last-message breakpoint, ONLY on tool calls: step N reads what step
  //     N-1 wrote. The prompt block itself is per call (transcript, directive),
  //     so on a no-tools call it would only add the 1.25x write premium.
  //  2. Shared-block breakpoint (R1 fix round 1, review I1), on tool AND
  //     no-tools calls: the end of the first system message when the builder
  //     marked one (council-brief.ts). That message is byte-identical across
  //     every call this model makes in the council, so the next call reads it.
  // Same model-id gate as applyAnthropicPromptCaching; calls with an unmarked
  // system string (research, legacy) keep their exact request.
  const system = toCouncilSystemMessages(args.system, args.modelId, args.providerId);
  const promptMessages: ModelMessage[] = [{ role: "user", content: args.prompt }];
  const cachedMessages =
    hasTools && args.modelId ? applyAnthropicPromptCaching(promptMessages, args.modelId) : promptMessages;
  const cacheModelId = cachedMessages !== promptMessages ? args.modelId : undefined;
  const prepareStep = cacheModelId
    ? async (opts: { stepNumber: number; messages: ModelMessage[] }) => {
        const res = ((await args.prepareStep?.(opts)) ?? {}) as { messages?: ModelMessage[] };
        return { ...res, messages: applyAnthropicPromptCaching(res.messages ?? opts.messages, cacheModelId) };
      }
    : args.prepareStep;
  const result = streamText({
    model: args.model,
    system,
    ...(cacheModelId ? { messages: cachedMessages } : { prompt: args.prompt }),
    ...(args.maxOutputTokens === undefined ? {} : { maxOutputTokens: args.maxOutputTokens }),
    maxRetries: 0,
    ...(args.temperature === undefined ? {} : { temperature: args.temperature }),
    ...(args.providerOptions ? { providerOptions: args.providerOptions as never } : {}),
    ...(hasTools ? { tools: args.tools, stopWhen: args.stopWhen, prepareStep: prepareStep as never } : {}),
    ...(args.output ? { output: args.output } : {}),
    abortSignal: combineAbortSignals(args.abortSignal, stall.signal),
  });
  let text = "";
  let reasoningText = "";
  let usage: unknown;
  let finishReason: string | undefined;
  const toolCalls: Array<{ toolCallId: string; toolName: string; input?: unknown; result?: unknown }> = [];
  const byId = new Map<string, (typeof toolCalls)[number]>();
  try {
    for await (const part of result.fullStream) {
      // Re-arm on EVERY chunk (including reasoning-delta and step boundaries):
      // the guard must catch a dead socket, not punish a slow-but-alive model.
      stall.pet();
      switch (part.type) {
        case "text-delta": {
          const d = (part as { text?: string }).text ?? "";
          text += d;
          args.onDelta?.(d.length);
          break;
        }
        case "reasoning-delta": {
          // Reasoning deltas count as liveness: a reasoning model streams these
          // for minutes before its first text-delta, and that silent-on-text
          // window is precisely what gets misread as a hang.
          const d = (part as { text?: string }).text ?? "";
          reasoningText += d;
          args.onDelta?.(d.length);
          break;
        }
        case "tool-call": {
          const p = part as { toolCallId: string; toolName: string; input?: unknown };
          const tc = { toolCallId: p.toolCallId, toolName: p.toolName, input: p.input };
          byId.set(p.toolCallId, tc);
          toolCalls.push(tc);
          break;
        }
        case "tool-result": {
          const p = part as { toolCallId: string; output?: unknown };
          const tc = byId.get(p.toolCallId);
          if (tc) {
            tc.result = p.output;
            await args.onToolResult?.({
              toolCallId: p.toolCallId,
              toolName: tc.toolName,
              input: tc.input,
              output: p.output,
            });
          }
          break;
        }
        case "tool-error": {
          const p = part as { toolCallId: string; error: unknown };
          const tc = byId.get(p.toolCallId);
          if (tc) {
            tc.result = { error: describeError(p.error).message };
            await args.onToolResult?.({
              toolCallId: p.toolCallId,
              toolName: tc.toolName,
              input: tc.input,
              output: tc.result,
            });
          }
          break;
        }
        case "finish":
          usage = (part as { totalUsage?: unknown; usage?: unknown }).totalUsage ?? (part as { usage?: unknown }).usage;
          finishReason = (part as { finishReason?: string }).finishReason;
          break;
        case "error": {
          const raw = (part as { error?: unknown }).error;
          // A plain `{ type: "error", error: {…} }` object: keep its provider message.
          throw raw instanceof Error ? raw : new Error(describeError(raw).message, { cause: raw });
        }
        default:
          break;
      }
    }
  } catch (err) {
    // A watchdog abort surfaces as an AbortError from the iterator (or, on some
    // providers, as an `abort` part that ends the stream). Re-label it: without
    // this the caller sees a bare "aborted" and cannot tell a provider stall
    // from the user pressing Esc — the two want opposite handling.
    if (stall.fired()) throw new Error(STALL_ERROR_MESSAGE);
    throw err;
  } finally {
    stall.dispose();
  }
  // Stream ended cleanly but the watchdog had already fired (abort delivered as
  // a stream part rather than a throw) — surface it rather than returning a
  // truncated answer as if it were complete.
  if (stall.fired()) throw new Error(STALL_ERROR_MESSAGE);
  // Resolves to the schema-validated object once the stream has finished; rejects
  // (NoObjectGeneratedError) when the streamed text does not satisfy the schema.
  // The stream FINISHED, so the provider already billed this attempt: remember its
  // usage against the validation error so the caller can still record it.
  let output: unknown;
  if (args.output) {
    try {
      output = await result.output;
    } catch (err) {
      if (err !== null && typeof err === "object") billedUsageByError.set(err, usage);
      throw err;
    }
  }
  return { text, usage, finishReason, reasoningText: reasoningText || undefined, toolCalls, output };
}

/**
 * Test-only handle on the private stream collector, so `onDelta` (the liveness
 * signal that tells a slow reasoning call from a hung one) is directly
 * assertable without standing up a full council run. Not for production use.
 * @internal
 */
export const __testCollectStreamText = collectStreamText;

/**
 * Persist a council provider-call failure into `interaction_logs`, ALONGSIDE
 * the existing `logger.error` — before this, the council path's only writer
 * for a provider failure was debug.log, so `usage forensics` and every
 * DB-based analysis were structurally blind to this entire failure class
 * (confirmed: `SELECT … WHERE event_type='error' AND metadata_json LIKE
 * '%China%'` over the whole DB returns exactly one row, and only because that
 * one happened to hit the MAIN orchestrator path instead). Reuses the exact
 * `summarizeApiErrorForLog` envelope the main path already writes
 * (tool-engine.ts) so status code / url host / response body / isRetryable
 * land in the SAME shape next to main-path rows — `event_type='error'` is
 * shared, `event_subtype` is prefixed `council_<kind>_` so the three call
 * sites (generate/debate/research) stay distinguishable within that shared
 * type.
 *
 * Best-effort: a DB failure here must never break a council run (No-Silent-
 * Catch — the write failure is still logged, once, with context).
 *
 * Also drives Fix 2: when the failure classifies as non-retryable
 * entitlement/auth (401/403 + SDK isRetryable:false), the model is recorded
 * in the session-scoped blocklist (model-blocklist.ts) so later calls in the
 * same session skip it instead of repeating the same rejected call.
 */
function recordCouncilProviderFailure(args: {
  sessionId: string | undefined;
  kind: "generate" | "debate" | "research";
  modelId: string;
  resolvedModelId: string | undefined;
  providerId: string;
  durationMs: number;
  aborted: boolean;
  err: unknown;
}): void {
  const { sessionId, kind, modelId, resolvedModelId, providerId, durationMs, aborted, err } = args;
  const forensics = summarizeApiErrorForLog(err);
  const described = describeError(err);
  const message = described.message;
  try {
    const authError = isAuthenticationError(err) || forensics?.statusCode === 401 || forensics?.statusCode === 403;
    logCouncilInteraction(sessionId, "error", {
      eventSubtype: `council_${kind}_${authError ? "auth" : "api"}`,
      model: modelId,
      durationMs,
      data: {
        message: message.slice(0, 200),
        code: described.code,
        errorType: described.type,
        status: described.status,
        resolvedModelId,
        provider: providerId,
        aborted,
        ...(forensics ? { forensics } : {}),
      },
    });
  } catch (logErr) {
    console.error(
      `[council/llm] interaction-log write for provider failure failed: ${logErr instanceof Error ? logErr.message : String(logErr)}`,
      { modelId, kind },
    );
  }

  if (isNonRetryableAuthFailure(forensics) && forensics) {
    blockModel(sessionId, modelId, { statusCode: forensics.statusCode as number, reason: message.slice(0, 300) });
  }
}

/**
 * Test-only handle on the private failure recorder, so Fix 1 (DB write) and
 * Fix 2 (blocklist) are directly assertable without driving a full streamText
 * call through `generate`/`debate`/`research`. Not for production use.
 * @internal
 */
export const __testRecordCouncilProviderFailure = recordCouncilProviderFailure;

/**
 * The BashTool a council member's tools run on: a throwaway fork of the
 * session's, never the session's own (see {@link BashTool.fork}).
 *
 * `workerScope: true` — a council member is a secondary agent on a machine it
 * shares with the main session's dev servers and builds. workerScope refuses
 * shell process termination (`taskkill`/`kill`/`pkill`/`Stop-Process`, build-
 * server shutdown, `nuget locals --clear`, also nested through `bash -c`),
 * which would act on PIDs the member does not own. Research reads and probes;
 * it does not need process control, and workerScope leaves `cd`, builds and
 * tests alone, so it costs no legitimate capability.
 */
function councilBashFork(bash: BashTool): BashTool {
  return bash.fork({ workerScope: true });
}

export function createCouncilLLM(
  bash: BashTool,
  mode: AgentMode,
  sessionId: string | undefined,
  stats: CouncilStats,
  onToolResult?: import("./types.js").CouncilToolEvidenceSink,
  /**
   * Prompt-cache identity, used ONLY for the `council:<id>:<model>` seed. A
   * detached council runs with `persistSession: false` (no `sessionId`), so the
   * host passes its `getPromptCacheSessionId()` here; it must never be used for
   * usage recording, logInteraction, model blocklist scope or breadcrumbs.
   */
  cacheSessionId?: string,
): CouncilLLM {
  // Stamp every subsequent breadcrumb with this session so a crash trail can be
  // tied back to the run in interaction_logs / usage_events.
  setBreadcrumbSession(sessionId);
  // FC3 — one paid call: the session usage row (when there is a session) AND the
  // per-council cost record, from the same usage. The cost record never depends on
  // a session id, so detached councils report their spend too.
  const billCouncilCall = (
    phase: string,
    modelId: string,
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
  ): void => {
    recordCouncilUsage(sessionId, modelId, usage);
    try {
      addCouncilCallCost(stats, phase, modelId, usage);
    } catch (err) {
      logger.error("orchestrator", "[council.cost] per-council cost accumulation failed", {
        phase,
        modelId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
  return {
    councilStats: stats,
    isModelBlocked(modelId: string): boolean {
      return isModelBlockedInScope(sessionId, modelId);
    },
    takeModelBlockWarning(modelId: string): string | undefined {
      const info = getBlockedModel(sessionId, modelId);
      if (!info) return undefined;
      if (!consumeBlockNotification(sessionId, modelId)) return undefined;
      return formatBlockedModelWarning(info);
    },
    async generate(
      modelId: string,
      system: string,
      prompt: string,
      maxTokens = 4096,
      onUsage?: UsageCallback,
      signal?: AbortSignal,
      onDiagnostics?: GenerateDiagnosticsCallback,
    ): Promise<string> {
      // G2 forensics. Every field below is OBSERVED, never inferred: `diag` is
      // mutated at the exact points the events happen, so `requestIssued:false`
      // on an empty completion is proof the "" came from a short-circuit before
      // the network rather than from the provider.
      const diagStart = Date.now();
      const diag: CouncilGenerateDiagnostics = {
        durationMs: 0,
        viaMock: false,
        requestIssued: false,
        sdkAttempts: 0,
        streamedChars: 0,
        rawTextChars: 0,
        textChars: 0,
        signalAbortedAtStart: signal?.aborted === true,
        signalAbortedAtEnd: false,
      };
      const emitDiagnostics = (): void => {
        if (!onDiagnostics) return;
        diag.durationMs = Date.now() - diagStart;
        diag.signalAbortedAtEnd = signal?.aborted === true;
        try {
          onDiagnostics(diag);
        } catch (diagErr) {
          logger.error("orchestrator", "[council.generate] onDiagnostics callback threw", {
            modelId,
            message: diagErr instanceof Error ? diagErr.message : String(diagErr),
          });
        }
      };
      const mock = getMockLlm();
      if (mock) {
        stats.calls++;
        const result = await mock.complete({ prompt });
        const mockText = stripThinkBlocks(result.text);
        diag.viaMock = true;
        diag.rawTextChars = (result.text ?? "").length;
        diag.textChars = mockText.length;
        emitDiagnostics();
        return mockText;
      }
      const providerId = detectProviderForModel(modelId);
      await ensureCouncilFactory(providerId);
      const { runtime, providerOptions: councilProviderOptions } = resolveCouncilRuntime(
        modelId,
        sessionId,
        cacheSessionId,
      );
      // Resolve once so the debug record reports the budget actually sent, not
      // the caller's pre-resolution `maxTokens` argument.
      const genMaxOut = maxOutSpread(runtime, maxTokens);
      const t0 = Date.now();
      // Combine the user-abort signal (when threaded from runCouncil) with the
      // per-call wall-clock deadline. Without the parent signal, an Esc/Ctrl-C
      // during the longest generate calls (8192-token synthesis, clarify, leader
      // eval) was a no-op — the call ran to completion or hit the 5-min timeout.
      // Read the budget ONCE per call: it is `0` (no deadline) inside an `/ideal`
      // run, and the signal and the race must agree on that.
      const councilTimeoutMs = councilLlmTimeoutMs();
      const { signal: timedSignal, cleanup: cleanupTimeout } = withTimeoutSignal(signal, councilTimeoutMs);
      // Round 6 (G8 HIGH B): a `generate()` call is invisible to the
      // top-level turn watchdog exactly like a sub-agent's — it runs inside
      // ONE tool/phase call from the parent turn's perspective, and nothing
      // it does gets yielded up as a StreamChunk. `onDelta` below already
      // fires on every streamed chunk (was: cost/diagnostics only) — also
      // ping turn progress there, and run a bounded pinger for the pre-first-
      // byte wait, bounded by THIS call's own timeout.
      //
      // Round 7 (LOW-MEDIUM): `councilTimeoutMs` is `0` inside an `/ideal`
      // run (isIdealRunUnlimited() — no wall-clock deadline at all, since
      // legitimate reasoning work there must not be cut short). Round 6
      // read that as "no ceiling" for the PRE-FIRST-BYTE pinger too, which
      // let a genuinely dead connection (zero bytes, ever) ping forever in
      // that mode — a dead socket is not "budget being spent", it is exactly
      // the class of hang this mechanism exists to stop propping up. So the
      // pre-first-byte pinger is bounded by `getFirstTokenTimeoutMs()` even
      // when `councilTimeoutMs` is 0; PER-CHUNK pings (`onDelta` below) stay
      // genuinely unbounded in `/ideal` mode, since those ARE real, measured
      // progress, not an unconditional grant.
      const councilGeneratePingCeilingMs = councilTimeoutMs > 0 ? councilTimeoutMs : getFirstTokenTimeoutMs();
      const stopCouncilGeneratePing = startPeriodicTurnProgressPing({
        maxMs: councilGeneratePingCeilingMs,
        onCeiling: () => {
          breadcrumb("council.generate.pingCeiling", { modelId, maxMs: councilGeneratePingCeilingMs });
        },
      });
      try {
        const result = await withDeadlineRace(
          () =>
            withVisibleRetry(
              () => {
                // Observed, not inferred: we are past runtime/key resolution and
                // are entering the SDK call right now. This is the single flag
                // that separates "the provider returned nothing" from "we never
                // called the provider" on an empty-completion record.
                diag.requestIssued = true;
                diag.sdkAttempts++;
                // Stream + collect (NOT generateText). The codex/oauth endpoint
                // 400s on non-stream requests ("Stream must be set to true"),
                // which nulled every council eval/clarify/synthesis on a codex
                // session → the opaque "evaluation unavailable" card. See
                // collectStreamText's doc for the full diagnosis.
                return collectStreamText({
                  model: runtime.model,
                  modelId: runtime.modelId,
                  providerId,
                  system,
                  prompt,
                  ...genMaxOut,
                  // Never hardcode temperature: some upstreams (Moonshot/Kimi via
                  // opencode-go) reject any value but their pinned one, which
                  // failed every clarify/spec call on a Kimi session. resolveTemperature
                  // omits the field or clamps to the model's fixed value.
                  temperature: resolveTemperature(providerId, runtime.modelInfo, 0.7),
                  providerOptions: councilProviderOptions,
                  abortSignal: timedSignal,
                  onDelta: (chars: number) => {
                    if (chars > 0) diag.streamedChars += chars;
                    noteCouncilStreamDelta(chars);
                    // Round 6 (G8 HIGH B): every real chunk from this call is
                    // proof of life the top-level turn watchdog otherwise
                    // never sees — ping on every one, mirroring the
                    // sub-agent stream's per-chunk ping in stream-runner.ts.
                    pingTurnProgress();
                  },
                });
              },
              { label: "council.generate" },
            ),
          councilRaceDeadlineMs(councilTimeoutMs),
          "council.generate",
          signal,
        );
        cleanupTimeout();
        stopCouncilGeneratePing();
        stats.calls++;
        const durMs = Date.now() - t0;
        const callUsage = logCouncilCost({
          callsite: "council.generate",
          provider: providerId,
          modelId,
          rawUsage: (result as { usage?: unknown }).usage,
          systemChars: system.length,
          promptChars: prompt.length,
          durationMs: durMs,
        });
        onUsage?.(callUsage);
        billCouncilCall("generate", modelId, callUsage);
        writeDebugRecord({
          kind: "generate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          systemChars: system.length,
          promptChars: prompt.length,
          maxTokens: genMaxOut.maxOutputTokens ?? maxTokens,
          durationMs: durMs,
          ok: true,
          textChars: (result.text ?? "").length,
          reasoningChars: (result as { reasoningText?: string }).reasoningText?.length,
          finishReason: (result as { finishReason?: string }).finishReason,
          usage: (result as { usage?: unknown }).usage,
        });
        const finalText = stripThinkBlocks(result.text);
        diag.rawTextChars = (result.text ?? "").length;
        diag.textChars = finalText.length;
        diag.finishReason = (result as { finishReason?: string }).finishReason;
        diag.outputTokens = callUsage.outputTokens;
        emitDiagnostics();
        return finalText;
      } catch (err) {
        cleanupTimeout();
        stopCouncilGeneratePing();
        emitDiagnostics();
        // Capture the provider-side detail (status code + response body +
        // request param shape) that `err.message` alone drops — a generic
        // "Bad Request" on the council path was previously undiagnosable
        // because collectStreamText re-throws only the message. PII-safe,
        // no-op unless MUONROI_DEBUG_LLM_WIRE=1. (No-Silent-Catch.)
        wireDebug.logError(providerId, err);
        writeDebugRecord({
          kind: "generate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          systemChars: system.length,
          promptChars: prompt.length,
          maxTokens: genMaxOut.maxOutputTokens ?? maxTokens,
          durationMs: Date.now() - t0,
          ok: false,
          textChars: 0,
          error: err instanceof Error ? err.name : "unknown",
        });
        // Always-on (writeDebugRecord above is opt-in): a council call that dies
        // must name its model + provider + elapsed in debug.log. The bare
        // "The operation timed out." in crash.log for session 811336618ee0 could
        // not be tied to a model, a phase, or even to the council at all.
        const described = describeError(err);
        logger.error("orchestrator", "[council.generate] call failed", {
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          error: described.message,
          errorCode: described.code,
          errorType: described.type,
          status: described.status,
        });
        // Fix 1 (DB-blind council failures) + Fix 2 (non-retryable entitlement
        // blocklist) — see recordCouncilProviderFailure doc comment.
        recordCouncilProviderFailure({
          sessionId,
          kind: "generate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          err,
        });
        throw err;
      }
    },

    /**
     * Schema-validated generation over the STREAMING transport (`streamText` +
     * `Output.object`), through the same runtime/providerOptions path as
     * generate/debate/research.
     *
     * The planner used to call `generateObject`, which issues a non-stream
     * request without the council cache identity. Captured on the wire against
     * the ChatGPT codex backend: HTTP 400 `{"detail":"Stream must be set to
     * true"}` every time. Streaming is the universal transport; the council
     * key (`council:<session>:<model>`) rides in `providerOptions` exactly as
     * for every other council call. Deadline + user-abort are the caller's
     * (`signal`); the stall watchdog is inside `collectStreamText`.
     */
    async generateStructured<T>(
      modelId: string,
      system: string,
      prompt: string,
      schema: ZodType<T, unknown>,
      signal?: AbortSignal,
      onUsage?: UsageCallback,
    ): Promise<T> {
      if (getMockLlm()) {
        throw new Error("structured output is unavailable on the mock council LLM");
      }
      const providerId = detectProviderForModel(modelId);
      await ensureCouncilFactory(providerId);
      const { runtime, providerOptions: councilProviderOptions } = resolveCouncilRuntime(
        modelId,
        sessionId,
        cacheSessionId,
      );
      const t0 = Date.now();
      try {
        const result = await collectStreamText({
          model: runtime.model,
          modelId: runtime.modelId,
          providerId,
          system,
          prompt,
          providerOptions: councilProviderOptions,
          abortSignal: signal,
          output: Output.object({ schema }) as Output.Output<unknown, unknown, never>,
          onDelta: (chars: number) => {
            noteCouncilStreamDelta(chars);
            pingTurnProgress();
          },
        });
        stats.calls++;
        const callUsage = logCouncilCost({
          callsite: "council.generateStructured",
          provider: providerId,
          modelId,
          rawUsage: result.usage,
          systemChars: system.length,
          promptChars: prompt.length,
          durationMs: Date.now() - t0,
        });
        onUsage?.(callUsage);
        billCouncilCall("structured", modelId, callUsage);
        return result.output as T;
      } catch (err) {
        if (err !== null && typeof err === "object" && billedUsageByError.has(err)) {
          // Schema validation failed AFTER the stream finished: the call was billed.
          stats.calls++;
          const failedUsage = logCouncilCost({
            callsite: "council.generateStructured",
            provider: providerId,
            modelId,
            rawUsage: billedUsageByError.get(err),
            systemChars: system.length,
            promptChars: prompt.length,
            durationMs: Date.now() - t0,
          });
          onUsage?.(failedUsage);
          billCouncilCall("structured", modelId, failedUsage);
        }
        const described = describeError(err);
        logger.error("orchestrator", "[council.generateStructured] call failed", {
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          error: described.message,
          errorCode: described.code,
          errorType: described.type,
          status: described.status,
        });
        wireDebug.logError(providerId, err);
        recordCouncilProviderFailure({
          sessionId,
          kind: "generate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          err,
        });
        throw err;
      }
    },

    async debate(
      modelId: string,
      system: string,
      prompt: string,
      signal?: AbortSignal,
      persistTrace?: ToolTraceEmitter,
      options?: { enableVerificationTools?: boolean },
      onUsage?: UsageCallback,
    ): Promise<{ text: string; toolCalls: Array<{ toolName: string; result?: unknown }> }> {
      const mock = getMockLlm();
      if (mock) {
        stats.calls++;
        const result = await mock.complete({ prompt });
        return { text: stripThinkBlocks(result.text), toolCalls: [] };
      }
      const providerId = detectProviderForModel(modelId);
      await ensureCouncilFactory(providerId);
      const { runtime, providerOptions: councilProviderOptions } = resolveCouncilRuntime(
        modelId,
        sessionId,
        cacheSessionId,
      );
      // Resolve ONCE so the request and the debug record cannot disagree. The
      // record used to log the raw `6144` literal while the wire may now carry
      // the model's declared ceiling — a forensics trap of exactly the kind
      // this budget bug was hidden behind.
      const debateMaxOut = maxOutSpread(runtime, 6144);

      // Verification tools — re-introduced after the no-tools fix (session
      // a7a5690d2049). The original failure was stepCountIs(4) + full toolset
      // letting reasoning models exhaust steps on exploratory tool chains and
      // return text="" finishReason="tool-calls". We now expose a TINY
      // read-only set (grep, read_file) under stepCountIs(2) — at most one
      // verification call, then forced text. Tier gate: only balanced/premium
      // models get tools (fast/reasoning-heavy Flash variants skip them).
      let verificationTools: ToolSet | undefined;
      let mcpBundleForDebate: McpToolBundle | null = null;
      if (options?.enableVerificationTools) {
        try {
          // Fork (not the session's tool): a council tool must never move the
          // caller's BashTool cwd. See BashTool.fork and councilBashFork.
          const builtins = createTools(councilBashFork(bash), mode);
          // Strict allowlist — NO bash/edit/write/task in debate verification.
          const ALLOWED = new Set(["grep", "read_file"]);
          const filtered: ToolSet = {};
          for (const [name, tool] of Object.entries(builtins)) {
            if (ALLOWED.has(name)) filtered[name] = tool;
          }
          // Optional MCP read-only tools (web_fetch / web_search / context7).
          try {
            mcpBundleForDebate = await buildMcpToolSet(loadMcpServers());
            if (mcpBundleForDebate?.tools) {
              for (const [name, tool] of Object.entries(mcpBundleForDebate.tools)) {
                if (/tavily|web[_-]?fetch|web[_-]?search|context7|firecrawl|exa/i.test(name)) {
                  filtered[name] = tool;
                }
              }
            }
          } catch (err) {
            // MCP is optional here — debate continues with builtins only — but a
            // silent swallow hid which server failed and why. (No-Silent-Catch.)
            console.error(
              `[council/llm] debate MCP tool discovery failed, continuing with builtins only: ${err instanceof Error ? err.message : String(err)}`,
              { modelId, provider: providerId },
            );
          }
          verificationTools = wrapToolsWithEeCheck(filtered, sessionId ?? "council-debate");
        } catch (err) {
          // fail-open: the debate turn still runs, just without verification tools.
          console.error(
            `[council/llm] debate verification toolset build failed, running without tools: ${err instanceof Error ? err.message : String(err)}`,
            { modelId, provider: providerId },
          );
        }
      }

      // sanitizeHistory is identity for every provider (kept as a hook for
      // future provider-specific quirks). Reasoning round-trips natively —
      // see src/providers/__tests__/reasoning-roundtrip.test.ts.
      const debateCaps = getProviderCapabilities(providerId);

      const t0 = Date.now();
      // Read the budget ONCE per call: it is `0` (no deadline) inside an `/ideal`
      // run, and the signal and the race must agree on that.
      const councilTimeoutMs = councilLlmTimeoutMs();
      const { signal: timedSignal, cleanup: cleanupTimeout } = withTimeoutSignal(signal, councilTimeoutMs);
      try {
        const result = await withDeadlineRace(
          () =>
            withVisibleRetry(
              () =>
                // Stream + collect (NOT generateText). A debater on the codex/oauth
                // endpoint hits the same non-stream 400 ("Stream must be set to
                // true") that nulled the eval path; streaming is uniform across
                // providers. Tools (when the tier + circuit breaker allow) ride
                // through with stepCountIs(2) + the same sanitizeHistory prepareStep.
                collectStreamText({
                  model: runtime.model,
                  modelId: runtime.modelId,
                  providerId,
                  system,
                  prompt,
                  // Reasoning models (deepseek-v4-*, anthropic thinking) consume part
                  // of this budget on reasoning_tokens before producing user-visible
                  // text. E2E showed 2048 caused finishReason=length on 3KB debate
                  // prompts. 6144 leaves ~4000 tokens for text after typical reasoning
                  // overhead and avoids cuts mid-thought.
                  ...debateMaxOut,
                  // See generate(): capability-aware temperature (omit / clamp).
                  temperature: resolveTemperature(providerId, runtime.modelInfo, 0.7),
                  providerOptions: councilProviderOptions,
                  abortSignal: timedSignal,
                  // Push liveness for the round wrapper: a debate turn on a
                  // reasoning model runs near the 5-min ceiling, and the tick
                  // generator is not being pumped while Promise.all awaits.
                  onDelta: noteCouncilStreamDelta,
                  onToolResult: onToolResult && ((result) => onToolResult({ ...result, modelId, phase: "debate" })),
                  ...(verificationTools && Object.keys(verificationTools).length > 0
                    ? {
                        tools: verificationTools,
                        // Normal council: one verification call, then forced text.
                        // Inside `/ideal` there is no step count (user decision: no
                        // limits); the turn ends on the model's own stop, or when
                        // steps only repeat earlier calls with the same results.
                        stopWhen: isIdealRunUnlimited() ? createNoProgressStopWhen() : stepCountIs(2),
                        prepareStep: ({ stepNumber, messages }) => {
                          if (stepNumber < 1) return {};
                          const stripped = debateCaps.sanitizeHistory(messages as never) as typeof messages;
                          return stripped === messages ? {} : { messages: stripped };
                        },
                      }
                    : {}),
                }),
              { label: "council.debate" },
            ),
          councilRaceDeadlineMs(councilTimeoutMs),
          "council.debate",
          signal,
        );
        cleanupTimeout();
        stats.calls++;
        // No tool calls expected, but the AI SDK shape still has the field —
        // pass through for type compatibility.
        const toolCalls = (result.toolCalls ?? []) as Array<{
          toolName: string;
          args?: unknown;
          input?: unknown;
          result?: unknown;
        }>;
        for (const tc of toolCalls) {
          emitToolTrace(tc.toolName, tc.args ?? tc.input ?? {}, tc.result, persistTrace);
        }
        const debateUsage = logCouncilCost({
          callsite: "council.debate",
          role: "debater",
          provider: providerId,
          modelId,
          rawUsage: (result as { usage?: unknown }).usage,
          systemChars: system.length,
          promptChars: prompt.length,
          durationMs: Date.now() - t0,
          stepCount: toolCalls.length,
        });
        onUsage?.(debateUsage);
        billCouncilCall("debate", modelId, debateUsage);
        writeDebugRecord({
          kind: "debate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          systemChars: system.length,
          promptChars: prompt.length,
          maxTokens: debateMaxOut.maxOutputTokens ?? 6144,
          durationMs: Date.now() - t0,
          ok: true,
          textChars: (result.text ?? "").length,
          reasoningChars: (result as { reasoningText?: string }).reasoningText?.length,
          finishReason: (result as { finishReason?: string }).finishReason,
          toolCallCount: toolCalls.length,
          toolNames: toolCalls.map((t) => t.toolName),
          usage: (result as { usage?: unknown }).usage,
        });
        return {
          text: stripThinkBlocks(result.text),
          toolCalls: toolCalls as Array<{ toolName: string; result?: unknown }>,
        };
      } catch (err: unknown) {
        cleanupTimeout();
        const described = describeError(err);
        const errMsg = described.message;
        writeDebugRecord({
          kind: "debate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          systemChars: system.length,
          promptChars: prompt.length,
          maxTokens: debateMaxOut.maxOutputTokens ?? 6144,
          durationMs: Date.now() - t0,
          ok: false,
          textChars: 0,
          error: err instanceof Error ? err.name : "unknown",
        });
        logger.error("orchestrator", "[council.debate] call failed — panelist turn degraded", {
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          error: errMsg,
          errorCode: described.code,
          errorType: described.type,
          status: described.status,
        });
        recordCouncilProviderFailure({
          sessionId,
          kind: "debate",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          err,
        });
        return { text: `[debate failed: ${errMsg}]`, toolCalls: [] };
      } finally {
        await mcpBundleForDebate?.close().catch((err: unknown) => {
          logger.debug("mcp", "council debate MCP bundle close failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    },

    async research(
      modelId: string,
      topic: string,
      conversationContext: string,
      signal?: AbortSignal,
      persistTrace?: ToolTraceEmitter,
      options?: { internetFirst?: boolean },
      onUsage?: UsageCallback,
    ): Promise<string> {
      const mock = getMockLlm();
      if (mock) {
        stats.calls++;
        const result = await mock.complete({ prompt: topic });
        return stripThinkBlocks(result.text);
      }
      const providerId = detectProviderForModel(modelId);
      await ensureCouncilFactory(providerId);
      const { runtime, providerOptions: councilProviderOptions } = resolveCouncilRuntime(
        modelId,
        sessionId,
        cacheSessionId,
      );
      // Resolve once — see the same hoist in debate(): request and debug record
      // must report the identical budget.
      const researchMaxOut = maxOutSpread(runtime, 4096);

      // Per-call fork — research carries the FULL builtin set including bash, and
      // a member's `cd` must not move the session's shared BashTool (session
      // 7b2886c90a51: cwd_last ended in a sibling `probe/` project). Owned by this
      // call: cleaned up in `finally` so its background processes die with it.
      const researchBash = councilBashFork(bash);
      const builtinTools = createTools(researchBash, mode);

      // CQ-03: Lazy MCP bundle per research call — fail-open so builtins remain available
      let mcpBundle: McpToolBundle | null = null;
      try {
        mcpBundle = await buildMcpToolSet(loadMcpServers());
      } catch (err) {
        // MCP spawn failed — research continues with builtin tools only, but a
        // silent swallow hid which server failed and why. (No-Silent-Catch.)
        console.error(
          `[council/llm] research MCP tool discovery failed, continuing with builtins only: ${err instanceof Error ? err.message : String(err)}`,
          { modelId, provider: providerId },
        );
      }

      const mergedResearchTools: ToolSet = { ...builtinTools, ...(mcpBundle?.tools ?? {}) };
      const allTools: ToolSet = wrapToolsWithEeCheck(mergedResearchTools, sessionId ?? "council-research");

      // CQ-04: Detect URL in topic — inject mandatory browser instruction into system prompt
      const hasUrl = /https?:\/\/\S+/.test(topic);
      const internetFirst = options?.internetFirst === true;
      const systemPrompt = buildResearchSystemPrompt(hasUrl, internetFirst);

      // Warn early if internet-first mode is requested but no *working* web
      // research capability exists. The builtin `web_search`/`fetch_url` tools
      // are ALWAYS registered, so the old tool-NAME check was always true — even
      // when `web_search` will just return `ERROR no_tavily_key`, so the warning
      // never fired and internet-first research failed silently. Gate on real
      // capability: a Tavily key, or an MCP search/browser tool actually loaded
      // (builtins alone don't count — open-ended search needs the key).
      const hasTavilyKey = ((await getMcpKey("tavily")) || process.env.TAVILY_API_KEY || "").trim().length >= 10;
      const mcpSearchTool = Object.keys(mcpBundle?.tools ?? {}).some((n) =>
        /tavily|web[_-]?search|web[_-]?fetch|playwright|chrome|context7|firecrawl|exa|browser/i.test(n),
      );
      const internetToolAvailable = hasTavilyKey || mcpSearchTool;
      const internetGapWarning =
        internetFirst && !internetToolAvailable
          ? `\n\n## Research Gap\n- Internet-first mode requested but no working web-search capability ` +
            `(a Tavily API key or an MCP search/browser tool) is available. ` +
            `\`fetch_url\` still works for explicit URLs, but open-ended search is unavailable — ` +
            `findings will be limited to what the model already knows.`
          : "";

      const userPrompt = conversationContext
        ? `## Context\n${conversationContext}\n\n---\n\n## Research Topic\n${topic}\n\nInvestigate and report findings.`
        : `## Research Topic\n${topic}\n\nInvestigate and report findings.`;

      // sanitizeHistory hook (identity today) preserved for symmetry with
      // debate(). Reasoning round-trips natively across all 15 chained tool
      // steps — see src/providers/__tests__/reasoning-roundtrip.test.ts.
      const researchCaps = getProviderCapabilities(providerId);

      const t0 = Date.now();
      // Research is multi-step tool-using so give it 2x the standard deadline.
      const councilTimeoutMs = councilLlmTimeoutMs();
      const researchTimeoutMs = councilTimeoutMs > 0 ? Math.min(councilTimeoutMs * 2, 1_800_000) : 0;
      const { signal: timedSignal, cleanup: cleanupTimeout } = withTimeoutSignal(signal, researchTimeoutMs);
      try {
        const result = await withDeadlineRace(
          () =>
            withVisibleRetry(
              () =>
                // Stream + collect (NOT generateText) — the same migration
                // generate() and debate() already made. research() was the last
                // non-streaming council phase, and that had three consequences:
                // it 400s outright on the codex/oauth endpoint ("Stream must be
                // set to true"); it emits no delta, so the rail's liveness read
                // is blind for the whole phase and a hang looks like thinking;
                // and with no chunks there is nothing for a stall watchdog to
                // observe, so only the flat 600s deadline could end a dead
                // socket (measured: 600.005s burned on one call).
                collectStreamText({
                  model: runtime.model,
                  modelId: runtime.modelId,
                  providerId,
                  system: systemPrompt,
                  prompt: userPrompt,
                  tools: allTools,
                  // No step count inside `/ideal` (user decision: no limits);
                  // stop instead when steps only repeat earlier calls.
                  stopWhen: isIdealRunUnlimited() ? createNoProgressStopWhen() : stepCountIs(15),
                  prepareStep: ({ stepNumber, messages }) => {
                    if (stepNumber < 1) return {};
                    const stripped = researchCaps.sanitizeHistory(messages as never) as typeof messages;
                    return stripped === messages ? {} : { messages: stripped };
                  },
                  ...researchMaxOut,
                  // See generate(): capability-aware temperature (omit / clamp).
                  ...(() => {
                    const t = resolveTemperature(providerId, runtime.modelInfo, 0.3);
                    return t === undefined ? {} : { temperature: t };
                  })(),
                  onDelta: noteCouncilStreamDelta,
                  onToolResult: onToolResult && ((result) => onToolResult({ ...result, modelId, phase: "research" })),
                  // maxRetries:0 is baked into collectStreamText. Visible retry
                  // (src/utils/visible-retry.ts) replaces the SDK's silent
                  // exponential backoff (2,4,8,16,32s) so a SiliconFlow 429 reads
                  // as "[retry] rate-limited (429) — waiting Xs before attempt
                  // N/6" instead of a 62s blank window that looks hung.
                  providerOptions: councilProviderOptions,
                  abortSignal: timedSignal,
                }),
              { label: "council.research" },
            ),
          councilRaceDeadlineMs(researchTimeoutMs),
          "council.research",
          signal,
        );
        cleanupTimeout();
        const researchUsage = logCouncilCost({
          callsite: "council.research",
          role: "researcher",
          provider: providerId,
          modelId,
          rawUsage: (result as { usage?: unknown }).usage,
          systemChars: systemPrompt.length,
          promptChars: userPrompt.length,
          durationMs: Date.now() - t0,
          stepCount: (result.toolCalls ?? []).length,
        });
        onUsage?.(researchUsage);
        billCouncilCall("research", modelId, researchUsage);
        writeDebugRecord({
          kind: "research",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          systemChars: systemPrompt.length,
          promptChars: userPrompt.length,
          maxTokens: researchMaxOut.maxOutputTokens ?? 4096,
          durationMs: Date.now() - t0,
          ok: true,
          textChars: (result.text ?? "").length,
          reasoningChars: (result as { reasoningText?: string }).reasoningText?.length,
          finishReason: (result as { finishReason?: string }).finishReason,
          toolCallCount: (result.toolCalls ?? []).length,
          toolNames: (result.toolCalls ?? []).map((t) => (t as { toolName: string }).toolName),
          usage: (result as { usage?: unknown }).usage,
        });

        // Emit tool traces (CQ-22)
        const researchToolCalls = (result.toolCalls ?? []) as Array<{
          toolName: string;
          args?: unknown;
          input?: unknown;
          result?: unknown;
        }>;
        for (const tc of researchToolCalls) {
          emitToolTrace(tc.toolName, tc.args ?? tc.input ?? {}, tc.result, persistTrace);
        }

        // CQ-04: When URL present, verify at least one browser tool was invoked
        if (hasUrl) {
          // Use result.toolCalls (flat array across all steps) — more reliably typed than steps[].toolCalls
          const browserUsed = researchToolCalls.some(
            (tc) => tc.toolName.includes("playwright") || tc.toolName.includes("chrome") || tc.toolName === "fetch_url",
          );
          if (!browserUsed) {
            stats.calls++;
            return (
              result.text +
              "\n\n## Research Gap\n" +
              "- URL was present in topic but no browser tool was invoked. " +
              "Frontend findings unverified."
            );
          }
        }

        stats.calls++;
        return stripThinkBlocks(result.text) + internetGapWarning;
      } catch (err: unknown) {
        cleanupTimeout();
        const described = describeError(err);
        const errMsg = described.message;
        writeDebugRecord({
          kind: "research",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          systemChars: systemPrompt.length,
          promptChars: userPrompt.length,
          maxTokens: researchMaxOut.maxOutputTokens ?? 4096,
          durationMs: Date.now() - t0,
          ok: false,
          textChars: 0,
          error: err instanceof Error ? err.name : "unknown",
        });
        // Unlike generate/debate above, this catch previously had NO
        // unconditional logger call (writeDebugRecord above is opt-in,
        // MUONROI_COUNCIL_DEBUG_LOG-gated) — a research-phase provider failure
        // was invisible outside that opt-in file. Add both per No-Silent-Catch.
        logger.error("orchestrator", "[council.research] call failed — research phase degraded", {
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          provider: providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          error: errMsg,
          errorCode: described.code,
          errorType: described.type,
          status: described.status,
        });
        recordCouncilProviderFailure({
          sessionId,
          kind: "research",
          modelId,
          resolvedModelId: runtime.modelInfo?.id,
          providerId,
          durationMs: Date.now() - t0,
          aborted: signal?.aborted === true,
          err,
        });
        return (
          `## Source Code Findings\n[Research failed: ${errMsg}]\n\n` +
          `## Internet Findings\n_Not performed._\n\n` +
          `## Frontend Findings (live)\n_Not performed._`
        );
      } finally {
        await mcpBundle?.close().catch((err: unknown) => {
          logger.debug("mcp", "council research MCP bundle close failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
        await researchBash.cleanup().catch((err: unknown) => {
          console.error(
            `[council/llm] research bash fork cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
            { modelId },
          );
        });
      }
    },
  };
}

interface TracedGenerateArgs {
  phase: CouncilStatusPhase;
  label: string;
  detail?: string;
  role?: string;
  modelId: string;
  system: string;
  prompt: string;
  maxTokens?: number;
  /** Tick interval in ms. Default 1000. Set 0 to disable ticks. */
  tickIntervalMs?: number;
  /**
   * Per-call usage sink. `llm.generate` has always accepted one; nothing passed
   * it here, so leader/synthesis spend never reached anything but the aggregate
   * `usage_events` row. Threading it is what lets the rail's panel ledger show a
   * real "leader" line instead of a fabricated zero.
   */
  onUsage?: UsageCallback;
  /**
   * Per-call forensics sink (see {@link CouncilGenerateDiagnostics}). Diagnostics
   * only: `tracedGenerateWithFallback` uses it to tell an empty completion that
   * came from the provider apart from one that never reached the network.
   */
  onDiagnostics?: GenerateDiagnosticsCallback;
}

/**
 * Wraps `llm.generate` with start/tick/done status chunks so the UI can show
 * a live spinner row (e.g. `● Researching codebase... (12s)`).
 *
 * Returns the generated text via the AsyncGenerator return value.
 */
export async function* tracedGenerate(
  llm: CouncilLLM,
  args: TracedGenerateArgs,
): AsyncGenerator<StreamChunk, string, unknown> {
  const statusId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `status-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const start = Date.now();
  const tickInterval = args.tickIntervalMs ?? 1000;

  // G1 — the measured crash left a 7m11s hole in debug.log with no line at all.
  // The enter/exit pair plus the heartbeat armed below turn that hole into a
  // timestamped series carrying rss/heap at every sample.
  breadcrumb("council.phase.enter", {
    phase: args.phase,
    label: args.label,
    modelId: args.modelId,
    role: args.role,
    statusId,
    maxTokens: args.maxTokens,
    systemChars: args.system.length,
    promptChars: args.prompt.length,
  });
  const endHeartbeat = beginCouncilCall(`council.${args.phase}`, {
    label: args.label,
    modelId: args.modelId,
    statusId,
  });
  // finally: an abandoned generator (consumer stops iterating / calls .return())
  // must not leave this call registered as in flight — the heartbeat would keep
  // reporting a call that is over. The timer itself is unref'd and can never
  // hold the process open; this guards the noise, not the lifetime.
  try {
    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "start",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: 0,
      },
    };

    // Race generate vs ticks: drain ticks between generate slices using Promise.race.
    let resolved = false;
    let resultText = "";
    let resultErr: unknown = null;

    const generatePromise = (async () => {
      try {
        resultText = await llm.generate(
          args.modelId,
          args.system,
          args.prompt,
          args.maxTokens,
          args.onUsage,
          undefined,
          args.onDiagnostics,
        );
      } catch (err) {
        resultErr = err;
      } finally {
        resolved = true;
      }
    })();

    while (!resolved) {
      if (tickInterval <= 0) {
        await generatePromise;
        break;
      }
      const tickPromise = new Promise<void>((resolve) => setTimeout(resolve, tickInterval));
      await Promise.race([generatePromise, tickPromise]);
      if (resolved) break;
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "tick",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
        },
      };
    }

    await generatePromise;

    endHeartbeat();

    if (resultErr) {
      const errMsg = describeError(resultErr).message;
      breadcrumb("council.phase.exit", {
        phase: args.phase,
        label: args.label,
        modelId: args.modelId,
        statusId,
        elapsedMs: Date.now() - start,
        outcome: "error",
        errorMessage: errMsg,
      });
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "error",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
          errorMessage: errMsg,
        },
      };
      throw resultErr;
    }

    breadcrumb("council.phase.exit", {
      phase: args.phase,
      label: args.label,
      modelId: args.modelId,
      statusId,
      elapsedMs: Date.now() - start,
      outcome: "done",
      textChars: resultText.length,
    });

    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "done",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: Date.now() - start,
      },
    };

    return resultText;
  } finally {
    endHeartbeat();
  }
}

/**
 * One candidate's failure inside a council model-fallback chain.
 *
 * `reason` separates the three ways a chain advances, which a bare `catch {}`
 * had collapsed into "something happened, we moved on":
 *  - "error"            — the call threw; `statusCode` / `errorMessage` say why
 *  - "empty-completion" — the call SUCCEEDED and was billed but returned no
 *                         usable text (e.g. the whole output budget spent inside
 *                         <think>, stripped to "")
 *  - "blocked"          — skipped; the model was blocklisted earlier this session
 */
export interface CouncilCandidateFailure {
  fromModel: string;
  /** Next candidate to be tried, or null when the chain is exhausted. */
  toModel: string | null;
  reason: "error" | "empty-completion" | "blocked";
  /** 1-based index of this candidate. */
  attempt: number;
  totalCandidates: number;
  provider?: string;
  errorName?: string;
  errorMessage?: string;
  statusCode?: number;
  /** Truncated provider response body, for the log only — never the wire. */
  responseBodyTrunc?: string;
  /** True on the single terminal record emitted when every candidate failed. */
  exhausted?: boolean;
  /**
   * Wall-clock ms this candidate took, measured around the `tracedGenerate`
   * delegation. G2: the crash record showed three `empty-completion`s inside
   * 5ms, which no real network call can produce — but the record could not say
   * so, because it carried no duration at all. Now it does.
   */
  elapsedMs?: number;
  /**
   * `signal.aborted` sampled the instant this attempt began.
   *
   * Where it is meaningful (verified 2026-09-09): `tracedGenerate` itself passes
   * `undefined` for `CouncilLLM.generate`'s `signal`, so the value depends
   * entirely on the wrapper in front of the LLM. `withCouncilSignal`
   * (src/council/index.ts) substitutes the run's signal when the caller's is
   * undefined, so `/council` and the orchestrator product loop DO have one;
   * `createProductLlm` (src/product-loop/sprint-runner.ts) forwards no signal at
   * all, so it reads `false` there. Left absent rather than defaulted, so an
   * unknown is never dressed up as a `false`.
   */
  signalAbortedAtStart?: boolean;
  /**
   * Full per-call forensics from `CouncilLLM.generate` — in particular
   * `requestIssued`, which is what finally separates "the provider returned
   * nothing" from "we never called the provider". Absent when the candidate was
   * skipped (blocked) or when the LLM implementation does not report them.
   */
  diagnostics?: CouncilGenerateDiagnostics;
}

/**
 * Provider id for a model, or undefined when it cannot be derived.
 *
 * Deliberately returns `undefined` rather than defaulting to a provider string:
 * per the Zero Hardcode Rule a provider must come from `detectProviderForModel`
 * or not be claimed at all — a wrong-but-plausible provider on a failure record
 * is worse than an absent one, because it misdirects the next investigation.
 */
function safeDetectProvider(modelId: string): string | undefined {
  try {
    return detectProviderForModel(modelId);
  } catch (err) {
    logger.error("orchestrator", "[council.generateWithFallback] provider detection failed", {
      modelId,
      message: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Emit the `model-fallback` LiveEvent for one candidate failure.
 *
 * Uses the SAME `globalThis.__muonroiAgentRuntime.emitEvent` channel the
 * orchestrator already uses for `stream-retry` / `toast` (tool-engine.ts:980-997)
 * — no parallel channel, and no dependency from council code onto the UI layer.
 * Telemetry must never break a council run, so the emit is guarded; per the
 * No-Silent-Catch rule the guard still logs.
 */
function emitModelFallbackEvent(failure: CouncilCandidateFailure, label?: string): void {
  try {
    const runtime = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    if (!runtime?.emitEvent) return;
    runtime.emitEvent({
      t: "event",
      kind: "model-fallback",
      fromModel: failure.fromModel,
      toModel: failure.toModel,
      reason: failure.reason,
      attempt: failure.attempt,
      totalCandidates: failure.totalCandidates,
      ...(failure.exhausted ? { exhausted: true } : {}),
      ...(label ? { label } : {}),
      ...(failure.provider ? { provider: failure.provider } : {}),
      ...(typeof failure.statusCode === "number" ? { statusCode: failure.statusCode } : {}),
      ...(failure.errorName ? { errorName: failure.errorName } : {}),
      ...(failure.errorMessage ? { errorMessage: failure.errorMessage } : {}),
      ts: Date.now(),
    });
  } catch (emitErr) {
    logger.error("orchestrator", "[council.generateWithFallback] model-fallback telemetry failed", {
      modelId: failure.fromModel,
      message: emitErr instanceof Error ? emitErr.message : String(emitErr),
    });
  }
}

/**
 * Run {@link tracedGenerate} across a list of models, returning the first
 * non-empty completion. A model that throws (e.g. a flaky proxy returning
 * "Upstream request failed") or yields only whitespace advances to the next
 * candidate; fallback attempts are labelled so the timeline shows the retry.
 * Returns null when every candidate fails — the caller decides the degraded
 * fallback (e.g. a single-criterion spec). Dedupes the model list in order.
 */
export async function* tracedGenerateWithFallback(
  llm: CouncilLLM,
  args: Omit<TracedGenerateArgs, "modelId"> & {
    models: string[];
    /**
     * Called once per candidate that fails, and once more with `toModel: null`
     * when the chain is exhausted. This is how the reason SURVIVES to the caller:
     * the generator's `null` return says only "no text", so a terminal
     * `run-finished` / `sprint-halt` reason built from it could say nothing better
     * than "check provider reachability and API keys" — which reads identically
     * for a 429 (rate/credit limit → back off) and a 401 (bad key → stop), two
     * failures that call for opposite responses.
     */
    onCandidateFailure?: (failure: CouncilCandidateFailure) => void;
  },
): AsyncGenerator<StreamChunk, string | null, unknown> {
  const seen = new Set<string>();
  const models = args.models.filter((m) => m && !seen.has(m) && (seen.add(m), true));
  const failures: CouncilCandidateFailure[] = [];
  const chainStart = Date.now();
  const chainElapsedMs = (): number => Date.now() - chainStart;

  /** Log + record + emit one structured switch. Never throws. */
  const noteFailure = (failure: CouncilCandidateFailure): void => {
    failures.push(failure);
    // No-Silent-Catch: name the module, the operation, the model, the reason,
    // and — for an API error — the HTTP status and truncated response body.
    logger.error("orchestrator", "[council.generateWithFallback] candidate did not produce a completion", {
      label: args.label,
      modelId: failure.fromModel,
      provider: failure.provider,
      reason: failure.reason,
      attempt: failure.attempt,
      totalCandidates: failure.totalCandidates,
      nextModel: failure.toModel,
      statusCode: failure.statusCode,
      errorName: failure.errorName,
      message: failure.errorMessage,
      responseBody: failure.responseBodyTrunc,
      // G2 — the fields that make an "empty completion" interpretable.
      elapsedMs: failure.elapsedMs,
      signalAbortedAtStart: failure.signalAbortedAtStart,
      requestIssued: failure.diagnostics?.requestIssued,
      sdkAttempts: failure.diagnostics?.sdkAttempts,
      streamedChars: failure.diagnostics?.streamedChars,
      rawTextChars: failure.diagnostics?.rawTextChars,
      finishReason: failure.diagnostics?.finishReason,
      // outputTokens is deliberately NOT logged here: logger.redactObject()
      // replaces any key containing "token" with "[REDACTED]" (measured), so it
      // would only add noise. It is preserved verbatim in the breadcrumb JSONL,
      // which does not pass through the redactor.
      viaMock: failure.diagnostics?.viaMock,
    });
    breadcrumb("council.candidate.failed", {
      label: args.label,
      modelId: failure.fromModel,
      provider: failure.provider,
      reason: failure.reason,
      attempt: failure.attempt,
      totalCandidates: failure.totalCandidates,
      nextModel: failure.toModel,
      exhausted: failure.exhausted === true,
      elapsedMs: failure.elapsedMs,
      statusCode: failure.statusCode,
      errorMessage: failure.errorMessage,
      diagnostics: failure.diagnostics,
    });
    try {
      args.onCandidateFailure?.(failure);
    } catch (cbErr) {
      logger.error("orchestrator", "[council.generateWithFallback] onCandidateFailure callback threw", {
        modelId: failure.fromModel,
        message: cbErr instanceof Error ? cbErr.message : String(cbErr),
      });
    }
    emitModelFallbackEvent(failure, args.label);
  };

  for (let i = 0; i < models.length; i++) {
    const modelId = models[i];
    // Resolve once per candidate: safeDetectProvider LOGS on an unresolvable id,
    // so calling it from both the start breadcrumb and the failure record
    // doubled that line (observed while driving the instrumentation).
    const candidateProvider = safeDetectProvider(modelId);
    // Fix 2 — skip a candidate that already failed non-retryably (401/403 +
    // SDK isRetryable:false) earlier in this session instead of burning the
    // same rejected call again. Surface the reason once per model (not once
    // per call): `takeModelBlockWarning` returns text only the FIRST time
    // it's asked about a given blocked model in this scope.
    if (llm.isModelBlocked?.(modelId)) {
      const warning = llm.takeModelBlockWarning?.(modelId);
      if (warning) {
        yield { type: "toast", toastLevel: "warn", content: warning };
      }
      noteFailure({
        fromModel: modelId,
        toModel: models[i + 1] ?? null,
        reason: "blocked",
        attempt: i + 1,
        totalCandidates: models.length,
        provider: candidateProvider,
        elapsedMs: 0,
      });
      continue;
    }
    // G2 — a candidate had no START record at all: only failures were logged,
    // so an attempt that vanished mid-flight was indistinguishable from one that
    // never began. Record entry, then time the attempt.
    const attemptStart = Date.now();
    const attemptProvider = candidateProvider;
    breadcrumb("council.candidate.start", {
      label: args.label,
      phase: args.phase,
      modelId,
      attempt: i + 1,
      totalCandidates: models.length,
      provider: attemptProvider,
    });
    let diagnostics: CouncilGenerateDiagnostics | undefined;
    const captureDiagnostics: GenerateDiagnosticsCallback = (d) => {
      diagnostics = d;
    };
    try {
      const raw = yield* tracedGenerate(llm, {
        ...args,
        modelId,
        label: i > 0 ? `${args.label} (fallback: ${modelId})` : args.label,
        onDiagnostics: captureDiagnostics,
      });
      if (raw?.trim()) {
        breadcrumb("council.candidate.ok", {
          label: args.label,
          modelId,
          attempt: i + 1,
          elapsedMs: Date.now() - attemptStart,
          textChars: raw.length,
          diagnostics,
        });
        return raw;
      }
      // The call SUCCEEDED and was billed, but produced nothing usable. This is
      // not a hypothetical: a reasoning model given a small maxTokens budget can
      // spend the entire budget inside <think>, so `stripThinkBlocks` returns "".
      // Before this branch was instrumented it advanced to the next model in
      // total silence — no throw, no log, no event — which is how a StepFun-only
      // run ended up executing on two other vendors with no record of why.
      noteFailure({
        fromModel: modelId,
        toModel: models[i + 1] ?? null,
        reason: "empty-completion",
        attempt: i + 1,
        totalCandidates: models.length,
        provider: attemptProvider,
        elapsedMs: Date.now() - attemptStart,
        signalAbortedAtStart: diagnostics?.signalAbortedAtStart,
        diagnostics,
      });
    } catch (err) {
      // NOT a bare catch. The provider-side detail (status + body) is the whole
      // difference between "429 — out of credit, stop asking" and "401 — bad key":
      // identical-looking failures that call for opposite responses.
      const forensics = summarizeApiErrorForLog(err);
      noteFailure({
        fromModel: modelId,
        toModel: models[i + 1] ?? null,
        reason: "error",
        attempt: i + 1,
        totalCandidates: models.length,
        provider: attemptProvider,
        errorName: err instanceof Error ? err.name : typeof err,
        errorMessage: err instanceof Error ? err.message : String(err),
        statusCode: typeof forensics?.statusCode === "number" ? forensics.statusCode : undefined,
        responseBodyTrunc: typeof forensics?.responseBodyTrunc === "string" ? forensics.responseBodyTrunc : undefined,
        elapsedMs: Date.now() - attemptStart,
        signalAbortedAtStart: diagnostics?.signalAbortedAtStart,
        diagnostics,
      });
    }
  }

  // Chain exhausted. Emit one terminal record so the caller — and the terminal
  // run-finished / sprint-halt reason built from it — can name the ACTUAL cause
  // instead of a generic "check provider reachability and API keys".
  if (models.length > 0) {
    const last = failures[failures.length - 1];
    noteFailure({
      fromModel: last?.fromModel ?? models[models.length - 1],
      toModel: null,
      reason: last?.reason ?? "error",
      attempt: models.length,
      totalCandidates: models.length,
      exhausted: true,
      provider: last?.provider,
      errorName: last?.errorName,
      errorMessage: last?.errorMessage ?? summarizeCandidateFailures(failures),
      statusCode: last?.statusCode,
      elapsedMs: chainElapsedMs(),
      signalAbortedAtStart: last?.signalAbortedAtStart,
      diagnostics: last?.diagnostics,
    });
    breadcrumb("council.fallback.exhausted", {
      label: args.label,
      phase: args.phase,
      totalCandidates: models.length,
      elapsedMs: chainElapsedMs(),
      summary: summarizeCandidateFailures(failures),
      perCandidate: failures
        .filter((f) => !f.exhausted)
        .map((f) => ({
          modelId: f.fromModel,
          reason: f.reason,
          elapsedMs: f.elapsedMs,
          requestIssued: f.diagnostics?.requestIssued,
          streamedChars: f.diagnostics?.streamedChars,
          statusCode: f.statusCode,
        })),
    });
  }
  return null;
}

/**
 * One-line human summary of an exhausted fallback chain, e.g.
 * `step-3.5-flash: empty completion; glm-5.2: HTTP 429 Insufficient balance…`.
 *
 * This is the string a terminal reason should carry instead of the generic
 * "council bailed before synthesis — check provider reachability and API keys",
 * which was the only thing available while the reasons were being swallowed.
 */
export function summarizeCandidateFailures(failures: readonly CouncilCandidateFailure[]): string {
  const parts = failures
    .filter((f) => !f.exhausted)
    .map((f) => {
      if (f.reason === "empty-completion") return `${f.fromModel}: empty completion`;
      if (f.reason === "blocked") return `${f.fromModel}: skipped (blocked earlier this session)`;
      const status = typeof f.statusCode === "number" ? `HTTP ${f.statusCode} ` : "";
      return `${f.fromModel}: ${status}${(f.errorMessage ?? "unknown error").slice(0, 160)}`;
    });
  return parts.length > 0 ? parts.join("; ") : "no candidates were attempted";
}

interface TracedAsyncArgs {
  phase: CouncilStatusPhase;
  label: string;
  detail?: string;
  role?: string;
  tickIntervalMs?: number;
  /**
   * Optional push-based stream liveness reader (see {@link councilStreamLivenessReader}).
   * When supplied, every tick/done carries the chars streamed inside this window
   * and the age of the last delta — so a frozen `elapsedMs` (generator not being
   * pumped) can still be told apart from a genuinely stuck call.
   */
  liveness?: () => { streamedChars: number; lastDeltaAgeMs: number };
}

/**
 * Generic version of {@link tracedGenerate} for arbitrary async work
 * (e.g. `llm.research`, `Promise.all` over multiple model calls).
 */
export async function* tracedAsync<T>(
  fn: () => Promise<T>,
  args: TracedAsyncArgs,
): AsyncGenerator<StreamChunk, T, unknown> {
  const statusId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `status-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const start = Date.now();
  const tickInterval = args.tickIntervalMs ?? 1000;

  /** Never let a liveness read break the heartbeat it is meant to enrich. */
  const livenessFields = (): { streamedChars?: number; lastDeltaAgeMs?: number } => {
    if (!args.liveness) return {};
    try {
      const l = args.liveness();
      return { streamedChars: l.streamedChars, lastDeltaAgeMs: l.lastDeltaAgeMs };
    } catch (err) {
      console.error(
        `[council/llm] tracedAsync liveness read failed: ${err instanceof Error ? err.message : String(err)}`,
        { phase: args.phase, label: args.label },
      );
      return {};
    }
  };

  // Same G1 coverage as tracedGenerate, for the phases that do NOT go through
  // `llm.generate` — research, debate rounds, and any Promise.all fan-out.
  breadcrumb("council.phase.enter", {
    phase: args.phase,
    label: args.label,
    role: args.role,
    statusId,
    via: "tracedAsync",
  });
  const endHeartbeat = beginCouncilCall(`council.${args.phase}`, {
    label: args.label,
    role: args.role,
    statusId,
    via: "tracedAsync",
  });
  try {
    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "start",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: 0,
      },
    };

    let resolved = false;
    let result: T | undefined;
    let err: unknown = null;

    const work = (async () => {
      try {
        result = await fn();
      } catch (e) {
        err = e;
      } finally {
        resolved = true;
      }
    })();

    while (!resolved) {
      if (tickInterval <= 0) {
        await work;
        break;
      }
      const tick = new Promise<void>((resolve) => setTimeout(resolve, tickInterval));
      await Promise.race([work, tick]);
      if (resolved) break;
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "tick",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
          ...livenessFields(),
        },
      };
    }

    await work;

    if (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "error",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
          errorMessage: errMsg,
        },
      };
      breadcrumb("council.phase.exit", {
        phase: args.phase,
        label: args.label,
        statusId,
        via: "tracedAsync",
        elapsedMs: Date.now() - start,
        outcome: "error",
        errorMessage: errMsg,
      });
      throw err;
    }

    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "done",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: Date.now() - start,
        ...livenessFields(),
      },
    };

    breadcrumb("council.phase.exit", {
      phase: args.phase,
      label: args.label,
      statusId,
      via: "tracedAsync",
      elapsedMs: Date.now() - start,
      outcome: "done",
    });
    return result as T;
  } finally {
    endHeartbeat();
  }
}
