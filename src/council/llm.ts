import type { ToolSet } from "ai";
import { stepCountIs } from "ai";
import { getMcpKey } from "../mcp/mcp-keychain.js";
import type { McpToolBundle } from "../mcp/runtime.js";
import { buildMcpToolSet } from "../mcp/runtime.js";
import { createNoProgressStopWhen } from "../orchestrator/no-progress-guard.js";
import { getProviderCapabilities, resolveTemperature } from "../providers/capabilities.js";
import { detectProviderForModel } from "../providers/runtime.js";
import type { BashTool } from "../tools/bash.js";
import { createBuiltinTools as createTools } from "../tools/registry.js";
import type { AgentMode } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { loadMcpServers } from "../utils/settings.js";
import { withVisibleRetry } from "../utils/visible-retry.js";
import { addCouncilCallCost } from "./cost.js";
import { setBreadcrumbSession } from "./crash-breadcrumb.js";
import type { CouncilCallContext } from "./llm-call-context.js";
import { councilDebate } from "./llm-debate.js";
import { councilGenerate, councilGenerateStructured } from "./llm-generate.js";
import { getMockLlm } from "./llm-mock.js";
import {
  councilLlmTimeoutMs,
  councilRaceDeadlineMs,
  ensureCouncilFactory,
  maxOutSpread,
  resolveCouncilRuntime,
} from "./llm-runtime.js";
import {
  collectStreamText,
  councilBashFork,
  noteCouncilStreamDelta,
  recordCouncilProviderFailure,
} from "./llm-stream.js";
import {
  emitToolTrace,
  logCouncilCost,
  recordCouncilUsage,
  wrapToolsWithEeCheck,
  writeDebugRecord,
} from "./llm-telemetry.js";
import {
  consumeBlockNotification,
  formatBlockedModelWarning,
  getBlockedModel,
  isModelBlocked as isModelBlockedInScope,
} from "./model-blocklist.js";
import { buildResearchSystemPrompt } from "./prompts.js";
import { stripThinkBlocks } from "./strip-think.js";
import type { CouncilLLM, CouncilStats, ToolTraceEmitter, UsageCallback } from "./types.js";

export {
  councilLlmTimeoutMs,
  councilPromptCacheSeed,
  ensureCouncilFactory,
  getCouncilFactoryDeadlineMs,
} from "./llm-runtime.js";

export {
  __testCollectStreamText,
  __testRecordCouncilProviderFailure,
  councilStreamLivenessReader,
  noteCouncilStreamDelta,
} from "./llm-stream.js";
export { recordCouncilUsage } from "./llm-telemetry.js";

export type { CouncilCandidateFailure } from "./llm-traced.js";
export { summarizeCandidateFailures, tracedAsync, tracedGenerate, tracedGenerateWithFallback } from "./llm-traced.js";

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
  const ctx: CouncilCallContext = { bash, mode, sessionId, stats, onToolResult, cacheSessionId, billCouncilCall };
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
    generate: (...args) => councilGenerate(ctx, ...args),
    generateStructured: (modelId, system, prompt, schema, signal, onUsage) =>
      councilGenerateStructured(ctx, modelId, system, prompt, schema, signal, onUsage),
    debate: (...args) => councilDebate(ctx, ...args),
    research: (...args) => councilResearch(ctx, ...args),
  };
}

async function councilResearch(
  ctx: CouncilCallContext,
  modelId: string,
  topic: string,
  conversationContext: string,
  signal?: AbortSignal,
  persistTrace?: ToolTraceEmitter,
  options?: { internetFirst?: boolean },
  onUsage?: UsageCallback,
): Promise<string> {
  const { bash, mode, sessionId, stats, onToolResult, cacheSessionId, billCouncilCall } = ctx;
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
}
