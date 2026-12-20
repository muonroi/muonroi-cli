/**
 * src/agent-harness/mock-model.ts
 *
 * AI-SDK-level mock model for cost-leak verification.
 *
 * Background: src/providers/adapter.ts has a `globalThis.__muonroiMockLlm`
 * hook, but the orchestrator does NOT use that legacy Adapter path. It calls
 * AI SDK v6 `streamText({ model, ... })` with a model produced by
 * `createProviderFactory()` → `factory(canonicalId)`. To verify cost leaks
 * that live in the provider call (G1: dropped params, F1: providerOptions,
 * B3/B4: messages compaction across rounds), the mock must sit AT the
 * LanguageModelV3 layer where `streamText` does its work.
 *
 * AI SDK ships `MockLanguageModelV3` in `ai/test` for exactly this purpose.
 * It auto-records every `doStream` call into `.doStreamCalls` and accepts a
 * function OR an array of stream results (sequential per round).
 *
 * Usage (test code):
 *   const handle = createMockModel({ stream: [[<round-1 chunks>], [<round-2 chunks>]] });
 *   (globalThis as any).__muonroiMockModel = handle.model;
 *   ... drive the TUI ...
 *   const calls = handle.calls; // LanguageModelV3CallOptions[]
 *   expect(calls[0].maxOutputTokens).toBeUndefined();
 */

import { APICallError, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";

export type StreamChunks = LanguageModelV3StreamPart[];

export interface MockModelFixture {
  /**
   * Stream parts emitted per `doStream` call.
   * - Single array → same chunks on every call (rare, mostly for control tests).
   * - Array of arrays → one entry consumed per call. When exhausted, the last
   *   entry repeats (so multi-round loops don't crash if the fixture is short).
   */
  stream: StreamChunks | StreamChunks[];
  /**
   * JSON text returned per `doGenerate` call — the path `generateObject` uses
   * (research classifiers via `generateText`, etc.). NOTE: the council
   * `debate-planner` no longer uses this: it streams its structured plan
   * (`CouncilLLM.generateStructured`), so it reads the `stream` fixture. Without this the mock's `doGenerate`
   * returns `"{}"`, which `generateObject` schema-validates → throws → the
   * caller's retry/fallback path runs. Supply the exact object JSON to exercise
   * the happy path.
   * - Single string → same JSON on every call.
   * - Array → one entry consumed per call; last entry repeats when exhausted.
   */
  generate?: string | string[];
  /** Reported provider id. Default "mock". */
  provider?: string;
  /** Reported model id. Default "mock-model". */
  modelId?: string;
  /**
   * Response for PIL's model-first intent classifier (src/pil/llm-classify.ts).
   * Since the no-regex refactor (2026-07-07) PIL classifies EVERY turn by
   * calling the model with a distinctive system prompt ("Reply with ONE line of
   * EIGHT lowercase words…") and parses a comma-separated line. The generic
   * fixture stream ("Hello back!" / arbitrary chunks) does not parse → the turn
   * degrades to intentKind=UNKNOWN, which skips the flow gate and breaks routing
   * in E2E specs. The mock detects that classify call by its system prompt and
   * returns THIS line instead of consuming the turn fixture — so every spec gets
   * a sane classification for free. Override per-fixture when a spec needs a
   * specific taskType/intent/depth. Format:
   *   <taskType>,<style>,<intent>,<deliverable>,<depth>,<scope>,<lang>,<clarity>
   */
  classify?: string;
  /**
   * Milliseconds to wait before each streamed chunk. Default 0 (instant).
   *
   * A real provider takes seconds; the mock is instant, which makes anything
   * that only exists WHILE a call is in flight — a progress card, a spinner —
   * impossible to observe from a spec. Set this to hold the in-flight state open
   * long enough to assert on it. Keep it small: it is wall-clock in every spec
   * that sets it.
   */
  chunkDelayMs?: number;
  /**
   * Opt in to the PIL-classifier intercept described on `classify`. When true,
   * a `doStream` call carrying the classifier's system prompt is answered with
   * `classify` (or DEFAULT_CLASSIFY_LINE) WITHOUT consuming a turn fixture.
   *
   * This is a convenience for the file-based E2E harness (`loadMockModelFromDir`
   * sets it true by default) whose fixtures supply agent turn-rounds and must
   * not spend a round on the classify call. Direct in-memory callers
   * (`createMockModel`/`installMockModel`, e.g. llm-classify.test.ts) leave it
   * OFF so the fixture stream they configure IS delivered to the classifier —
   * otherwise every classification would collapse to DEFAULT_CLASSIFY_LINE.
   * Setting `classify` implies opting in.
   */
  autoClassify?: boolean;
  /**
   * Per-role stream queues, chosen by the call's system prompt. The first route
   * whose `systemIncludes` substring occurs in the system text serves the call
   * from ITS OWN cursor (same exhaust-repeats-last rule as `stream`); a call no
   * route matches falls through to `stream`.
   *
   * Why: the TUI's top-level agent is the orchestrator, which has no write/shell
   * tools and dispatches workers as detached background processes
   * (src/orchestrator/delegation-dispatch.ts). Each worker process loads the SAME
   * `--mock-llm` dir with a fresh cursor, so a single shared `stream` queue
   * would replay the orchestrator's `task` round to the worker. Routing on the
   * worker role line ("You are the General sub-agent", src/orchestrator/
   * prompts.ts) gives each role a deterministic script regardless of which
   * process serves it.
   */
  routes?: ReadonlyArray<{ systemIncludes: string; stream: StreamChunks | StreamChunks[] }>;
}

/**
 * System-prompt substring that uniquely identifies PIL's model-first intent
 * classifier call (see SYSTEM_PROMPT in src/pil/llm-classify.ts). Kept in sync
 * with that constant's opening line.
 */
const CLASSIFY_SIGNATURE = "Reply with ONE line of EIGHT lowercase words";

/**
 * Other ANCILLARY model calls a normal turn makes besides the agent round.
 *
 * These fire on their own schedule and are not what any E2E fixture is scripting,
 * but they are still `doStream` calls — so without an intercept each one EATS a
 * fixture round and the agent receives someone else's chunks. Measured in
 * flow-hard-gate: the recorded calls were
 *   [0] session-naming  [1] classify  [2] compaction-proposer  [3] AGENT
 * so the title call consumed the `write_file` tool-call round and the agent got a
 * text-stop round instead — it never emitted the tool call, so the tool result and
 * the follow-up round never happened and `agentCalls.length` stuck at 1. The same
 * starvation is why bash-output-get and scope-adherence saw too few agent rounds.
 *
 * Each entry answers with a harmless canned line and, like the classifier above,
 * does NOT advance the fixture cursor. Keep the signatures in sync with the
 * prompts they name; a stale signature silently reintroduces the round theft.
 */
const ANCILLARY_SIGNATURES: ReadonlyArray<{ label: string; signature: string; reply: string }> = [
  {
    label: "title",
    // src/orchestrator/orchestrator.ts TITLE_SYSTEM_PROMPT
    signature: "You are a session-naming assistant",
    reply: "Mock session",
  },
  {
    label: "compaction-proposer",
    // src/orchestrator/compaction-proposer-prompt.ts COMPACT_PROPOSER_SYSTEM_PROMPT
    signature: "You are a conversation-compaction proposer",
    // "do not compact" — keeps the transcript intact so specs assert on the real
    // prompt rather than a summary of it.
    reply: "NO_COMPACTION_NEEDED",
  },
];

/**
 * Safe default classification: a non-chitchat coding task of standard depth.
 * `intent=task` keeps the toolset + flow gate active; `standard` depth avoids
 * forcing heavy-only paths. First word MUST be a valid taskType.
 */
const DEFAULT_CLASSIFY_LINE = "generate, balanced, task, code, standard, local, english, clear";

/** Concatenated text of every `system` message in a doStream call's prompt. */
function systemPromptText(options: LanguageModelV3CallOptions): string {
  const prompt = (options as { prompt?: unknown }).prompt;
  if (!Array.isArray(prompt)) return "";
  const parts: string[] = [];
  for (const msg of prompt) {
    const m = msg as { role?: string; content?: unknown };
    if (m.role !== "system") continue;
    if (typeof m.content === "string") parts.push(m.content);
    else if (Array.isArray(m.content)) {
      for (const c of m.content) {
        const t = (c as { text?: string }).text;
        if (typeof t === "string") parts.push(t);
      }
    }
  }
  return parts.join("\n");
}

/**
 * Placeholder a scripted tool-call `input` may carry to reuse a value the run
 * produced at runtime (a background job id, a result digest) that a static
 * fixture cannot know: `{{prior:<key>}}` resolves to the value of the most
 * recent `<key>=<value>` or `"<key>": "<value>"` in the conversation the model
 * is being called with (user, assistant and tool-result text, newest first).
 */
const PRIOR_PLACEHOLDER = /\{\{prior:([A-Za-z][\w-]*)\}\}/g;

/** All prompt text, newest message first (tool results stringified). */
function promptTextsNewestFirst(options: LanguageModelV3CallOptions): string[] {
  const prompt = (options as { prompt?: unknown }).prompt;
  if (!Array.isArray(prompt)) return [];
  const texts: string[] = [];
  for (const msg of prompt) {
    const content = (msg as { content?: unknown }).content;
    if (typeof content === "string") {
      texts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as { text?: unknown; output?: { value?: unknown }; input?: unknown };
      if (typeof p.text === "string") texts.push(p.text);
      else if (p.output !== undefined)
        texts.push(typeof p.output.value === "string" ? p.output.value : JSON.stringify(p.output.value));
    }
  }
  return texts.reverse();
}

function lookupPrior(texts: string[], key: string): string | undefined {
  // `key` is constrained by PRIOR_PLACEHOLDER to [A-Za-z][\w-]*, so it needs no escaping.
  const patterns = [
    new RegExp(String.raw`\b${key}=([\w.-]+)`),
    new RegExp(String.raw`\\?"${key}\\?"\s*:\s*\\?"([\w.-]+)`),
  ];
  for (const text of texts) {
    for (const re of patterns) {
      const m = re.exec(text);
      if (m?.[1]) return m[1];
    }
  }
  return undefined;
}

/** Resolve `{{prior:<key>}}` placeholders in scripted tool-call inputs. */
export function resolvePriorPlaceholders(chunks: StreamChunks, options: LanguageModelV3CallOptions): StreamChunks {
  if (!chunks.some((c) => c.type === "tool-call" && typeof c.input === "string" && c.input.includes("{{prior:")))
    return chunks;
  const texts = promptTextsNewestFirst(options);
  return chunks.map((c) => {
    if (c.type !== "tool-call" || typeof c.input !== "string" || !c.input.includes("{{prior:")) return c;
    const input = c.input.replace(PRIOR_PLACEHOLDER, (whole, key: string) => {
      const value = lookupPrior(texts, key);
      if (value === undefined) {
        process.stderr.write(`[mock-model] unresolved placeholder ${whole} in tool-call ${c.toolName}\n`);
        return whole;
      }
      return value;
    });
    return { ...c, input };
  });
}

export interface MockModelHandle {
  /** The mock model instance — assign to `globalThis.__muonroiMockModel`. */
  model: MockLanguageModelV3;
  /**
   * Read-only view of every `doStream` invocation, in call order.
   * AI SDK populates this automatically on each call.
   */
  readonly calls: ReadonlyArray<LanguageModelV3CallOptions>;
  /** Clear call history between specs. */
  reset(): void;
}

function isNestedArray(v: StreamChunks | StreamChunks[]): v is StreamChunks[] {
  return Array.isArray(v) && v.length > 0 && Array.isArray(v[0]);
}

/**
 * A round containing `{type:"stall", stallMs}` models a provider that accepts
 * the request and then holds the socket open without sending a byte (session
 * 7f24048ad75d: `lastPhase:"mainStream.provider"`, 120s of silence, watchdog
 * kill). The part is consumed here, never forwarded. The silence ends after
 * `stallMs` or when the request's abort signal fires, whichever is first — a
 * real fetch rejects on abort, and a stall that ignored the signal would not
 * be a faithful model of one.
 */
function splitStall(chunks: StreamChunks): { chunks: StreamChunks; stallMs: number } {
  let stallMs = 0;
  const rest: StreamChunks = [];
  for (const c of chunks) {
    if ((c as { type?: string }).type === "stall") {
      stallMs = Math.max(stallMs, Number((c as { stallMs?: number }).stallMs ?? 0));
      continue;
    }
    rest.push(c);
  }
  return { chunks: rest, stallMs };
}

function stallThenStream(
  chunks: StreamChunks,
  stallMs: number,
  signal: AbortSignal | undefined,
): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    async start(controller) {
      try {
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new DOMException("aborted", "AbortError"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, stallMs);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

/** The stream for one scripted round: honours a `stall` part, else paced by `chunkDelayMs`. */
function roundStream(
  chunks: StreamChunks,
  options: LanguageModelV3CallOptions,
  chunkDelayMs: number,
): ReadableStream<LanguageModelV3StreamPart> {
  const { chunks: parts, stallMs } = splitStall(chunks);
  if (stallMs > 0) return stallThenStream(parts, stallMs, options.abortSignal);
  return simulateReadableStream<LanguageModelV3StreamPart>({
    chunks: parts,
    initialDelayInMs: chunkDelayMs || null,
    chunkDelayInMs: chunkDelayMs || null,
  });
}

/**
 * A round whose chunk is `{type:"error", rejectRequest:true, error}` makes
 * doStream itself REJECT — the shape of a real provider answering with an HTTP
 * error status before any chunk (e.g. 503 "engine overloaded"), as opposed to
 * an in-stream `error` part. Retry layers that wrap the request initiation can
 * only be exercised this way.
 */
function rejectIfRequested(chunks: readonly LanguageModelV3StreamPart[], label: string): void {
  const rejection = chunks.find(
    (c) =>
      (c as { type?: string; rejectRequest?: boolean }).type === "error" &&
      (c as { rejectRequest?: boolean }).rejectRequest === true,
  ) as { error?: unknown } | undefined;
  if (!rejection) return;
  if (process.env.MUONROI_DEBUG_MOCK_MODEL === "1") {
    process.stderr.write(`[mock-model] doStream ${label} → rejecting request
`);
  }
  throw rejection.error instanceof Error ? rejection.error : new Error(String(rejection.error));
}

/**
 * Build a MockLanguageModelV3 with sequenced or fixed responses.
 *
 * The mock's `doStream` returns a `simulateReadableStream` that emits the
 * configured chunks. AI SDK's `streamText` consumes them, runs the tool loop,
 * and (when chunks request tool-calls) calls `doStream` again with the
 * accumulated messages — giving us multi-round verification with no real
 * provider.
 */
export function createMockModel(fx: MockModelFixture): MockModelHandle {
  const streams: StreamChunks[] = isNestedArray(fx.stream) ? fx.stream : [fx.stream];
  const routes = (fx.routes ?? []).map((route) => ({
    systemIncludes: route.systemIncludes,
    streams: isNestedArray(route.stream) ? route.stream : [route.stream],
    cursor: 0,
  }));
  const generates: string[] = fx.generate === undefined ? [] : Array.isArray(fx.generate) ? fx.generate : [fx.generate];
  let callIdx = 0;
  let genIdx = 0;
  const provider = fx.provider ?? "mock";
  const modelId = fx.modelId ?? "mock-model";
  const classifyLine = fx.classify ?? DEFAULT_CLASSIFY_LINE;
  // Intercept the PIL classifier call ONLY when the fixture opts in (E2E
  // harness fixtures do, via loadMockModelFromDir). Direct in-memory callers
  // (llm-classify.test.ts) leave it off so the stream they configure IS
  // delivered to the classifier — intercepting would override their reply with
  // DEFAULT_CLASSIFY_LINE and make every classification collapse to "generate".
  const interceptClassify = fx.autoClassify === true || fx.classify !== undefined;
  const chunkDelayMs = Math.max(0, fx.chunkDelayMs ?? 0);

  const model = new MockLanguageModelV3({
    provider,
    modelId,
    doStream: async (options: LanguageModelV3CallOptions) => {
      // PIL model-first classifier call — answer with the parseable eight-word
      // line and DO NOT advance the turn-fixture cursor, so the classify call
      // (which fires on every turn) never steals the round chunks meant for the
      // agent's actual reply. Without this the generic fixture text fails
      // parseResponse → intentKind=UNKNOWN → flow gate/routing break in E2E.
      if (interceptClassify && systemPromptText(options).includes(CLASSIFY_SIGNATURE)) {
        if (process.env.MUONROI_DEBUG_MOCK_MODEL === "1") {
          process.stderr.write(`[mock-model] doStream classify → "${classifyLine}"\n`);
        }
        return {
          stream: simulateReadableStream<LanguageModelV3StreamPart>({
            chunks: textOnlyStream(classifyLine),
            initialDelayInMs: null,
            chunkDelayInMs: null,
          }),
        };
      }
      // Ancillary calls (title, compaction proposer) — same contract as the
      // classifier above: canned reply, cursor NOT advanced, so the fixture's
      // rounds always reach the agent in the order the spec wrote them.
      if (interceptClassify) {
        const sys = systemPromptText(options);
        const ancillary = ANCILLARY_SIGNATURES.find((a) => sys.includes(a.signature));
        if (ancillary) {
          if (process.env.MUONROI_DEBUG_MOCK_MODEL === "1") {
            process.stderr.write(`[mock-model] doStream ${ancillary.label} → "${ancillary.reply}" (cursor held)\n`);
          }
          return {
            stream: simulateReadableStream<LanguageModelV3StreamPart>({
              chunks: textOnlyStream(ancillary.reply),
              initialDelayInMs: null,
              chunkDelayInMs: null,
            }),
          };
        }
      }
      if (routes.length > 0) {
        const sys = systemPromptText(options);
        const route = routes.find((r) => sys.includes(r.systemIncludes));
        if (route) {
          const routed = resolvePriorPlaceholders(
            route.streams[Math.min(route.cursor, route.streams.length - 1)]!,
            options,
          );
          route.cursor += 1;
          rejectIfRequested(routed, `route "${route.systemIncludes}" #${route.cursor}`);
          if (process.env.MUONROI_DEBUG_MOCK_MODEL === "1") {
            process.stderr.write(
              `[mock-model] doStream route "${route.systemIncludes}" #${route.cursor} → ${routed.length} parts, types=${routed.map((c) => c.type).join(",")}\n`,
            );
          }
          return { stream: roundStream(routed, options, chunkDelayMs) };
        }
      }
      const chunks = resolvePriorPlaceholders(streams[Math.min(callIdx, streams.length - 1)]!, options);
      callIdx += 1;
      rejectIfRequested(chunks, `#${callIdx}`);
      if (process.env.MUONROI_DEBUG_MOCK_MODEL === "1") {
        // Useful when diagnosing harness specs that stall before streamText —
        // a missing log line means doStream was never invoked.
        process.stderr.write(
          `[mock-model] doStream #${callIdx} → ${chunks.length} parts, types=${chunks.map((c) => c.type).join(",")}\n`,
        );
      }
      // Only the turn stream honours the delay — the classify intercept above
      // fires on EVERY turn, so pacing it would tax specs that just want a
      // slow answer.
      return { stream: roundStream(chunks, options, chunkDelayMs) };
    },
    // doGenerate backs `generateObject` / non-streaming `generateText`. The AI
    // SDK reads the first text content part as the object JSON (generateObject)
    // or the completion text (generateText). Default "{}" keeps the mock from
    // throwing "Not implemented" — generateObject then schema-rejects it and the
    // caller's retry/fallback runs. Supply `generate` to drive the happy path.
    doGenerate: async () => {
      const text = generates.length > 0 ? generates[Math.min(genIdx, generates.length - 1)]! : "{}";
      genIdx += 1;
      if (process.env.MUONROI_DEBUG_MOCK_MODEL === "1") {
        process.stderr.write(
          `[mock-model] doGenerate #${genIdx} → ${text.length} chars\nCALLER:\n${new Error().stack}\n`,
        );
      }
      return {
        content: [{ type: "text" as const, text }],
        finishReason: { unified: "stop" as const, raw: undefined },
        usage: buildUsage(10, text.length),
        warnings: [],
      };
    },
  });

  return {
    model,
    get calls() {
      return model.doStreamCalls;
    },
    reset() {
      model.doStreamCalls.length = 0;
      callIdx = 0;
      genIdx = 0;
      for (const route of routes) route.cursor = 0;
    },
  };
}

function buildUsage(
  inputTotal: number,
  outputTotal: number,
): {
  inputTokens: { total: number; noCache: number; cacheRead: number | undefined; cacheWrite: number | undefined };
  outputTokens: { total: number; text: number; reasoning: number | undefined };
} {
  return {
    inputTokens: { total: inputTotal, noCache: inputTotal, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: outputTotal, text: outputTotal, reasoning: undefined },
  };
}

/**
 * Convenience: emit a single-step text response.
 * Common for control tests that don't need multi-round behavior.
 */
export function textOnlyStream(text: string, usage?: { inputTokens: number; outputTokens: number }): StreamChunks {
  const id = "t1";
  const inputTotal = usage?.inputTokens ?? 10;
  const outputTotal = usage?.outputTokens ?? text.length;
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id },
    {
      type: "finish",
      finishReason: { unified: "stop" as const, raw: undefined },
      usage: buildUsage(inputTotal, outputTotal),
    },
  ];
}

/**
 * Convenience: emit a deterministic error stream-part.
 *
 * Used by harness specs that need to verify the orchestrator's error-handling
 * path (and the resulting `toast` LiveEvent emitted by app.tsx). The
 * `LanguageModelV3StreamPart` of type `error` is what real providers emit when
 * the API rejects or fails mid-stream; orchestrator.ts handles it by yielding
 * a `type:"error"` StreamChunk, which app.tsx maps to a `toast` event.
 *
 * Unlike `mock-llm.ts` error injection (which depends on prompt-substring
 * matching surviving the system-prompt prefix), this emits unconditionally on
 * every `doStream` call, making it deterministic in CI.
 */
export function errorStream(opts?: { message?: string; injectStreamStart?: boolean }): StreamChunks {
  const message = opts?.message ?? "mock LLM error: simulated provider failure";
  const parts: StreamChunks = [];
  if (opts?.injectStreamStart !== false) {
    parts.push({ type: "stream-start", warnings: [] });
  }
  parts.push({ type: "error", error: new Error(message) });
  parts.push({
    type: "finish",
    finishReason: { unified: "error" as const, raw: undefined },
    usage: buildUsage(0, 0),
  });
  return parts;
}

/**
 * Convenience: emit a tool-call step. The next `doStream` call will receive
 * the tool result appended to the message history (AI SDK handles this).
 */
export function toolCallStream(opts: {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  usage?: { inputTokens: number; outputTokens: number };
}): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId: opts.toolCallId,
      toolName: opts.toolName,
      input: JSON.stringify(opts.input),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls" as const, raw: undefined },
      usage: buildUsage(opts.usage?.inputTokens ?? 50, opts.usage?.outputTokens ?? 20),
    },
  ];
}

/**
 * Loaded fixture handle. Extends the basic MockModelHandle with the optional
 * provider-quirk simulation fields parsed out of the fixture file. The caller
 * (e.g. the mock-llm wiring in src/cli/entry/harness-seams.ts) is expected to assign these to the
 * `__muonroiMock*` globals atomically so `resolveModelRuntime` sees a
 * consistent picture.
 */
export interface LoadedMockModelHandle extends MockModelHandle {
  unsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
  defaultProviderOptions?: Record<string, unknown>;
}

/**
 * Fixture-file loader. Reads JSON files in `dir` looking for `{model: ...}`
 * blocks. The first file with a `model` block is used; remaining files are
 * inspected by mock-llm (text-only fallback) without conflict.
 *
 * Returns `null` if no fixture in the directory declares a `model` block —
 * caller decides whether to fall back to mock-llm or fail.
 *
 * Fixture file schema:
 *
 *   {
 *     "model": {
 *       "provider": "mock",
 *       "modelId": "mock-gpt",
 *       "stream": [/* StreamChunks (single round) OR StreamChunks[] (multi-round) *\/],
 *       "unsupportedParams": ["maxOutputTokens"],
 *       "defaultProviderOptions": { "openai": { "store": false } }
 *     }
 *   }
 *
 * `unsupportedParams` and `defaultProviderOptions` mirror the OAuth-registry
 * fields exposed by `resolveModelRuntime` so TUI E2E specs can verify G1
 * (param-drop) and F1 (provider-options injection) end-to-end.
 */
/**
 * Normalize fixture-JSON stream parts: when an `{ type: "error" }` part is
 * loaded from JSON, its `error` field arrives as a plain string. The
 * orchestrator's `humanizeApiError` accepts non-Error inputs, but the AI SDK
 * stream-loop (and downstream serializers) prefer `Error` instances. Wrap
 * string payloads here so the rest of the pipeline sees a uniform shape.
 */
function normalizeStreamChunks(chunks: StreamChunks): StreamChunks {
  const normalized = chunks.map((c) => {
    if (!c) return c;
    const part = c as any;
    if (part.type === "error") {
      const raw = part.error;
      return { ...part, error: buildFixtureError(raw) } as typeof c;
    }
    if (part.type === "text-delta") {
      const delta = part.delta ?? part.textDelta ?? part.text ?? "";
      const id = part.id ?? "txt-0";
      return { ...part, id, delta } as typeof c;
    }
    if (part.type === "reasoning-delta") {
      const delta = part.delta ?? part.textDelta ?? part.text ?? "";
      const id = part.id ?? "reasoning-0";
      return { ...part, id, delta } as typeof c;
    }
    return c;
  });

  const result: StreamChunks = [];
  const textIds = new Set<string>();
  const reasoningIds = new Set<string>();

  for (const part of normalized) {
    if (!part) continue;
    const p = part as any;
    if (p.type === "text-delta") {
      textIds.add(p.id ?? "txt-0");
    } else if (p.type === "reasoning-delta") {
      reasoningIds.add(p.id ?? "reasoning-0");
    }
  }

  const seenTextStart = new Set<string>();
  const seenTextEnd = new Set<string>();
  const seenReasoningStart = new Set<string>();
  const seenReasoningEnd = new Set<string>();

  for (const part of normalized) {
    if (!part) continue;
    const p = part as any;
    if (p.type === "text-start") {
      seenTextStart.add(p.id);
    } else if (p.type === "text-end") {
      seenTextEnd.add(p.id);
    } else if (p.type === "reasoning-start") {
      seenReasoningStart.add(p.id);
    } else if (p.type === "reasoning-end") {
      seenReasoningEnd.add(p.id);
    }
  }

  const firstTextDeltaIdx = new Map<string, number>();
  const lastTextDeltaIdx = new Map<string, number>();
  const firstReasoningDeltaIdx = new Map<string, number>();
  const lastReasoningDeltaIdx = new Map<string, number>();

  for (let i = 0; i < normalized.length; i++) {
    const p = normalized[i] as any;
    if (!p) continue;
    if (p.type === "text-delta") {
      const id = p.id ?? "txt-0";
      if (!firstTextDeltaIdx.has(id)) firstTextDeltaIdx.set(id, i);
      lastTextDeltaIdx.set(id, i);
    } else if (p.type === "reasoning-delta") {
      const id = p.id ?? "reasoning-0";
      if (!firstReasoningDeltaIdx.has(id)) firstReasoningDeltaIdx.set(id, i);
      lastReasoningDeltaIdx.set(id, i);
    }
  }

  for (let i = 0; i < normalized.length; i++) {
    const p = normalized[i] as any;
    if (!p) {
      result.push(p);
      continue;
    }

    if (p.type === "text-delta") {
      const id = p.id ?? "txt-0";
      if (firstTextDeltaIdx.get(id) === i && !seenTextStart.has(id)) {
        result.push({ type: "text-start", id });
      }
    } else if (p.type === "reasoning-delta") {
      const id = p.id ?? "reasoning-0";
      if (firstReasoningDeltaIdx.get(id) === i && !seenReasoningStart.has(id)) {
        result.push({ type: "reasoning-start", id });
      }
    }

    if (p.type === "finish") {
      const usage = p.usage ?? buildUsage(10, 10);
      result.push({ ...p, usage });
    } else {
      result.push(p);
    }

    if (p.type === "text-delta") {
      const id = p.id ?? "txt-0";
      if (lastTextDeltaIdx.get(id) === i && !seenTextEnd.has(id)) {
        result.push({ type: "text-end", id });
      }
    } else if (p.type === "reasoning-delta") {
      const id = p.id ?? "reasoning-0";
      if (lastReasoningDeltaIdx.get(id) === i && !seenReasoningEnd.has(id)) {
        result.push({ type: "reasoning-end", id });
      }
    }
  }

  return result;
}

/**
 * Turn a fixture `error` payload into the right runtime shape:
 * - an `APICallError` when the payload is an object carrying a `statusCode`
 *   (or `apiCallError: true`), so harness specs can exercise the orchestrator's
 *   status-aware paths (humanizeApiError 5xx canned text, summarizeApiErrorForLog
 *   forensics, retry classifier). `APICallError.isInstance` duck-types on a
 *   shared marker, so constructing it here satisfies the `isInstance` checks in
 *   error-utils.ts. A pure JSON fixture cannot otherwise build one (it would
 *   arrive as a plain string).
 * - a plain `Error` for string payloads (the common transient-message case).
 */
function buildFixtureError(raw: unknown): Error {
  if (raw instanceof Error) return raw;
  if (raw && typeof raw === "object") {
    const o = raw as {
      apiCallError?: boolean;
      statusCode?: number;
      message?: string;
      responseBody?: string;
      url?: string;
      isRetryable?: boolean;
    };
    if (o.apiCallError === true || typeof o.statusCode === "number") {
      return new APICallError({
        message: o.message ?? `mock API error${o.statusCode ? ` (HTTP ${o.statusCode})` : ""}`,
        url: o.url ?? "https://mock.invalid/v1/chat/completions",
        requestBodyValues: {},
        statusCode: o.statusCode,
        responseBody: o.responseBody,
        isRetryable: o.isRetryable,
      });
    }
  }
  return new Error(typeof raw === "string" ? raw : "mock LLM error");
}

export async function loadMockModelFromDir(dir: string): Promise<LoadedMockModelHandle | null> {
  // Diagnostic logging path. Without these messages, every failure mode
  // (directory missing, no .json files, malformed JSON, no `model` block)
  // returns `null` silently — and the caller (now src/cli/entry/harness-seams.ts) used to swallow
  // it, leaving the orchestrator to fall back to the real provider with a
  // fake API key. Result: dump file contains `[]`, cost-leak specs fail
  // with "expected 0 to be greater than or equal to 3" with no clue why.
  // (Evidence: harness CI run 26431994835.)
  const log = (msg: string): void => {
    process.stderr.write(`[mock-model] ${msg}\n`);
  };
  const { readdirSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  if (!existsSync(dir)) {
    log(`loadMockModelFromDir: dir does not exist: ${dir}`);
    return null;
  }
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch (err) {
    log(`loadMockModelFromDir: readdirSync(${dir}) failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  if (files.length === 0) {
    log(`loadMockModelFromDir: no .json files in ${dir}`);
    return null;
  }
  for (const f of files) {
    const full = join(dir, f);
    let raw: {
      model?: MockModelFixture & {
        unsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
        defaultProviderOptions?: Record<string, unknown>;
      };
    };
    try {
      raw = JSON.parse(readFileSync(full, "utf8"));
    } catch (err) {
      log(`loadMockModelFromDir: JSON parse failed for ${full}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (raw.model === undefined) {
      // Not fatal — caller iterates further. But log so the test author
      // knows why their fixture was ignored.
      log(`loadMockModelFromDir: ${full} has no "model" top-level key — skipping`);
      continue;
    }
    if (raw.model.stream === undefined) {
      log(`loadMockModelFromDir: ${full} has "model" but no "stream" — skipping`);
      continue;
    }
    // Wrap plain-string `error` payloads in Error instances before passing
    // to createMockModel, so the AI SDK stream-loop and orchestrator see a
    // consistent Error shape regardless of fixture serialization.
    const normalized: MockModelFixture = {
      // File-based E2E fixtures supply agent turn-rounds; auto-answer the PIL
      // classifier call so it never consumes a round (a fixture may still set
      // autoClassify:false to opt out, or classify:"…" to force a line).
      autoClassify: true,
      ...raw.model,
      stream: isNestedArray(raw.model.stream)
        ? raw.model.stream.map(normalizeStreamChunks)
        : normalizeStreamChunks(raw.model.stream),
      ...(raw.model.routes
        ? {
            routes: raw.model.routes.map((route) => ({
              systemIncludes: route.systemIncludes,
              stream: isNestedArray(route.stream)
                ? route.stream.map(normalizeStreamChunks)
                : normalizeStreamChunks(route.stream),
            })),
          }
        : {}),
    };
    const base = createMockModel(normalized);
    log(
      `loadMockModelFromDir: installed mock from ${full} (provider=${raw.model.provider ?? "mock"}, modelId=${raw.model.modelId ?? "mock-model"})`,
    );
    return {
      model: base.model,
      get calls() {
        return base.calls;
      },
      reset: base.reset,
      unsupportedParams: raw.model.unsupportedParams,
      defaultProviderOptions: raw.model.defaultProviderOptions,
    };
  }
  log(`loadMockModelFromDir: scanned ${files.length} file(s) in ${dir} but none declared a {model:...} block`);
  return null;
}

// ---------------------------------------------------------------------------
// Install / uninstall helpers — wire a mock into `globalThis` so the runtime
// (src/providers/runtime.ts) picks it up in place of the real provider model.
// ---------------------------------------------------------------------------

interface MockGlobals {
  __muonroiMockModel?: unknown;
  __muonroiMockUnsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
  __muonroiMockDefaultProviderOptions?: Record<string, unknown>;
  __muonroiMockModelInfo?: unknown;
}

export interface MockInstallOptions {
  fixture: MockModelFixture;
  /**
   * Simulate `factory.unsupportedParams` (set by OAuth registry in production).
   * Use this to verify G1: backend rejects `maxOutputTokens`/`temperature`.
   */
  unsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
  /**
   * Simulate `factory.defaultProviderOptions` (set by OAuth registry — e.g.
   * the OpenAI Codex backend injects `{store: false, instructions: ...}`).
   */
  defaultProviderOptions?: Record<string, unknown>;
  /**
   * Synthetic ModelInfo for non-catalog models. Set `reasoning: true` for
   * reasoning models so `shouldDropParam("temperature")` works correctly.
   */
  modelInfo?: Record<string, unknown>;
}

export interface InstalledMockHandle extends MockModelHandle {
  /** Remove the mock from globalThis. Idempotent. */
  uninstall(): void;
}

/**
 * Install a mock model on `globalThis` so `resolveModelRuntime` returns it
 * in place of the real provider model. Returns a handle with the recording
 * and an `uninstall()` to clear globals — call in `afterEach` to keep specs
 * isolated.
 */
/**
 * Phase H3 — exfiltrate mock-model recordings from a child process.
 *
 * Serializes `model.doStreamCalls` as JSON to `path`. Writes atomically via
 * `<path>.tmp` + `renameSync` so a parent spec never reads a half-written
 * file. Strict input shape — throws if `model.doStreamCalls` is missing.
 *
 * The serializer falls back to a hand-written shape when `JSON.stringify`
 * throws (e.g. circular tool refs). Each fallback entry preserves the fields
 * cost-leak specs actually assert against.
 */
/** Infix that marks a background-worker dump next to the parent's dump file. */
export const WORKER_DUMP_INFIX = ".worker-";

/**
 * Where THIS process dumps its recordings. A background delegation worker
 * (MUONROI_BACKGROUND_CHILD=1, see src/orchestrator/delegation-dispatch.ts) inherits the
 * parent's MUONROI_MOCK_MODEL_DUMP; writing the same file would overwrite the
 * orchestrator's recording after every worker doStream. Each worker therefore
 * writes a sibling `<base>.worker-<pid>.json` the spec reads separately.
 */
export function resolveMockDumpPath(basePath: string, env: NodeJS.ProcessEnv, pid: number): string {
  if (env.MUONROI_BACKGROUND_CHILD !== "1") return basePath;
  const stem = basePath.endsWith(".json") ? basePath.slice(0, -".json".length) : basePath;
  return `${stem}${WORKER_DUMP_INFIX}${pid}.json`;
}

export function dumpRecordings(
  path: string,
  model: MockLanguageModelV3 | { doStreamCalls: ReadonlyArray<unknown> },
): void {
  if (!model || !Array.isArray((model as { doStreamCalls?: unknown }).doStreamCalls)) {
    throw new Error("dumpRecordings: expected model with doStreamCalls array");
  }
  const calls = (model as { doStreamCalls: ReadonlyArray<unknown> }).doStreamCalls;
  let payload: string;
  try {
    payload = JSON.stringify(calls, null, 2);
  } catch {
    // Hand-written fallback for circular refs.
    const safe = calls.map((c) => {
      const opts = c as LanguageModelV3CallOptions & { headers?: unknown; tools?: Array<{ name?: string }> };
      return {
        prompt: opts.prompt,
        maxOutputTokens: opts.maxOutputTokens,
        temperature: opts.temperature,
        tools: Array.isArray(opts.tools) ? opts.tools.map((t) => ({ name: t.name })) : null,
        providerOptions: opts.providerOptions,
        headers: opts.headers,
      };
    });
    payload = JSON.stringify(safe, null, 2);
  }
  // Atomic write: temp file + rename. fs imports kept sync to stay safe in
  // process.on("exit") handlers where async work is silently dropped.
  // biome-ignore lint/style/noNonNullAssertion: node built-ins always present
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  const tmp = `${path}.tmp`;
  fs.writeFileSync(tmp, payload, "utf8");
  fs.renameSync(tmp, path);
}

export function installMockModel(opts: MockInstallOptions): InstalledMockHandle {
  const handle = createMockModel(opts.fixture);
  const g = globalThis as MockGlobals;
  g.__muonroiMockModel = handle.model;
  g.__muonroiMockUnsupportedParams = opts.unsupportedParams;
  g.__muonroiMockDefaultProviderOptions = opts.defaultProviderOptions;
  g.__muonroiMockModelInfo = opts.modelInfo;
  return {
    ...handle,
    get calls() {
      return handle.calls;
    },
    reset: handle.reset,
    uninstall() {
      const cur = globalThis as MockGlobals;
      if (cur.__muonroiMockModel === handle.model) {
        delete cur.__muonroiMockModel;
        delete cur.__muonroiMockUnsupportedParams;
        delete cur.__muonroiMockDefaultProviderOptions;
        delete cur.__muonroiMockModelInfo;
      }
    },
  };
}
