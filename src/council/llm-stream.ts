import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet } from "ai";
import { type Output, type stepCountIs, streamText } from "ai";
import { isAuthenticationError, summarizeApiErrorForLog } from "../orchestrator/error-utils.js";
import { createStallWatchdog, STALL_ERROR_MESSAGE } from "../orchestrator/stall-watchdog.js";
import { applyAnthropicPromptCaching, isAnthropicPromptCachingModel } from "../orchestrator/subagent-compactor.js";
import { noteToolActivityProgress } from "../orchestrator/tool-activity.js";
import { combineAbortSignals } from "../orchestrator/tool-utils.js";
import { getProviderCapabilities } from "../providers/capabilities.js";
import type { BashTool } from "../tools/bash.js";
import { describeError } from "../utils/describe-error.js";
import { getProviderStallTimeoutMs } from "../utils/settings.js";
import { splitCouncilSystem } from "./council-brief.js";
import { logCouncilInteraction } from "./interaction-sink.js";
import { blockModel, isNonRetryableAuthFailure } from "./model-blocklist.js";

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
export const billedUsageByError = new WeakMap<object, unknown>();

export async function collectStreamText(args: {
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
export function recordCouncilProviderFailure(args: {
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
export function councilBashFork(bash: BashTool): BashTool {
  return bash.fork({ workerScope: true });
}
