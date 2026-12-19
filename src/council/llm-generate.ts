// One job: plain-text and schema-validated council generation (generate, generateStructured):
// one streamed call per request with deadline, liveness pings, billing, diagnostics and
// failure records.
import { Output } from "ai";
import type { ZodType } from "zod";
import { pingTurnProgress, startPeriodicTurnProgressPing } from "../orchestrator/turn-progress.js";
import { resolveTemperature } from "../providers/capabilities.js";
import { detectProviderForModel } from "../providers/runtime.js";
import { wireDebug } from "../providers/wire-debug.js";
import { describeError } from "../utils/describe-error.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { getFirstTokenTimeoutMs } from "../utils/settings.js";
import { withVisibleRetry } from "../utils/visible-retry.js";
import { breadcrumb } from "./crash-breadcrumb.js";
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
  billedUsageByError,
  collectStreamText,
  noteCouncilStreamDelta,
  recordCouncilProviderFailure,
} from "./llm-stream.js";
import { logCouncilCost, writeDebugRecord } from "./llm-telemetry.js";
import { stripThinkBlocks } from "./strip-think.js";
import type { CouncilGenerateDiagnostics, GenerateDiagnosticsCallback, UsageCallback } from "./types.js";

export async function councilGenerate(
  ctx: CouncilCallContext,
  modelId: string,
  system: string,
  prompt: string,
  maxTokens = 4096,
  onUsage?: UsageCallback,
  signal?: AbortSignal,
  onDiagnostics?: GenerateDiagnosticsCallback,
): Promise<string> {
  const { sessionId, stats, cacheSessionId, billCouncilCall } = ctx;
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
}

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
export async function councilGenerateStructured<T>(
  ctx: CouncilCallContext,
  modelId: string,
  system: string,
  prompt: string,
  schema: ZodType<T, unknown>,
  signal?: AbortSignal,
  onUsage?: UsageCallback,
): Promise<T> {
  const { sessionId, stats, cacheSessionId, billCouncilCall } = ctx;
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
}
