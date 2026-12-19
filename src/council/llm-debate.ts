// One job: one council debater turn — the optional read-only verification toolset (builtin
// allowlist + MCP web filter), the streamed call, tool traces and billing; a failed call
// degrades to a `[debate failed: …]` turn instead of throwing.
import type { ToolSet } from "ai";
import { stepCountIs } from "ai";
import type { McpToolBundle } from "../mcp/runtime.js";
import { buildMcpToolSet } from "../mcp/runtime.js";
import { createNoProgressStopWhen } from "../orchestrator/no-progress-guard.js";
import { getProviderCapabilities, resolveTemperature } from "../providers/capabilities.js";
import { detectProviderForModel } from "../providers/runtime.js";
import { createBuiltinTools as createTools } from "../tools/registry.js";
import { describeError } from "../utils/describe-error.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { loadMcpServers } from "../utils/settings.js";
import { withVisibleRetry } from "../utils/visible-retry.js";
import type { CouncilCallContext } from "./llm-call-context.js";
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
import { emitToolTrace, logCouncilCost, wrapToolsWithEeCheck, writeDebugRecord } from "./llm-telemetry.js";
import { stripThinkBlocks } from "./strip-think.js";
import type { ToolTraceEmitter, UsageCallback } from "./types.js";

export async function councilDebate(
  ctx: CouncilCallContext,
  modelId: string,
  system: string,
  prompt: string,
  signal?: AbortSignal,
  persistTrace?: ToolTraceEmitter,
  options?: { enableVerificationTools?: boolean },
  onUsage?: UsageCallback,
): Promise<{ text: string; toolCalls: Array<{ toolName: string; result?: unknown }> }> {
  const { bash, mode, sessionId, stats, onToolResult, cacheSessionId, billCouncilCall } = ctx;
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
}
