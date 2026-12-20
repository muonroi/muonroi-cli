/**
 * Golden-record helper for `StreamRunner.runStream` (stream-runner.ts).
 *
 * Drives ONE worker call over the REAL AI-SDK multi-step loop with a
 * `MockLanguageModelV3` (createMockModel rounds, or a hand-built model) and
 * reduces what the call did to a stable, comparable record:
 *   - `result`: runStream's return value, or `throw:<name>:<message>`;
 *   - `activity`: every onActivity detail, in order;
 *   - `logs`: `level:namespace:message` for each logger call (context dropped);
 *   - `interactions`: logInteraction rows as `type/subtype#stepIndex`;
 *   - `events`: agent-runtime events (consecutive llm-token deltas merged);
 *   - `prompts`: per provider request, the tool count and one line per message part;
 *   - `usage`: recordUsage calls and the runner's billed usage after the call;
 *   - `callIds`: setCurrentCallId calls (`<uuid>` or `""`).
 *
 * The StreamRunner split moves runStream's code between modules; these records
 * must stay byte-identical across every move commit. Random ids are scrubbed.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { vi } from "vitest";
import { createMockModel, type StreamChunks } from "../../agent-harness/mock-model.js";
import * as eeIntercept from "../../ee/intercept.js";
import * as interactionLog from "../../storage/interaction-log.js";
import type { TaskRequest } from "../../types/index.js";
import * as loggerModule from "../../utils/logger.js";
import { logger } from "../../utils/logger.js";
import { type PreparedSubAgentCall, StreamRunner, type StreamRunnerDeps } from "../stream-runner.js";
import * as streamDrain from "../worker-stream-drain.js";

export const WORKER_REQUEST: TaskRequest = { agent: "general", description: "worker", prompt: "go" };

export const GOLDEN_USAGE = {
  inputTokens: { total: 100, noCache: 80, cacheRead: 20, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

export function toolRound(id: string, toolName: string, input: Record<string, unknown>): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: GOLDEN_USAGE },
  ];
}

export function textRound(text: string, finish: "stop" | "length" | "tool-calls" = "stop"): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: finish, raw: undefined }, usage: GOLDEN_USAGE },
  ];
}

export function reasoningOnlyRound(finish: "stop" | "length" = "length"): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r" },
    { type: "reasoning-delta", id: "r", delta: "thinking" },
    { type: "reasoning-end", id: "r" },
    { type: "finish", finishReason: { unified: finish, raw: undefined }, usage: GOLDEN_USAGE },
  ];
}

/** A mid-stream error part (not a request rejection). */
export function errorPartRound(message: string): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    { type: "error", error: new Error(message) },
  ] as unknown as StreamChunks;
}

/** A provider that accepts the request and never sends a byte until aborted. */
export const stallRound = (ms: number) => [{ type: "stall", stallMs: ms }] as unknown as StreamChunks;

export interface WorkerGolden {
  result: unknown;
  activity: string[];
  logs: string[];
  interactions: string[];
  events: string[];
  prompts: Array<{
    tools: number;
    maxOutputTokens?: number;
    temperature?: number;
    providerOptions?: string;
    lines: string[];
  }>;
  usage: { recorded: unknown[]; billed: unknown };
  callIds: string[];
}

export interface WorkerScenario {
  /** Scripted provider rounds (createMockModel); ignored when `model` is given. */
  rounds?: StreamChunks[];
  // biome-ignore lint/suspicious/noExplicitAny: provider-shaped mock model handle
  model?: any;
  tools?: Record<string, unknown>;
  /** Overrides merged into the PreparedSubAgentCall. */
  prepared?: Record<string, unknown>;
  /** Model info merged into childRuntime.modelInfo. */
  modelInfo?: Record<string, unknown>;
  sessionId?: string;
  signal?: AbortSignal;
  /** Pass a progress object (runStream's 4th argument); returned in the result record. */
  progress?: boolean;
  env?: Record<string, string>;
  /** Runs before the call (spies, globals); its return value runs in `finally`. */
  before?: () => (() => void) | undefined;
  /** Called with every onActivity detail (after recording it). */
  onActivity?: (detail: string) => void;
  /** Run runStream this many times on ONE runner (same prepared); `result` becomes an array. */
  repeat?: number;
  /** logInteraction throws for this event type (after recording) — the fail-open logging path. */
  interactionThrowsOn?: string;
  /** The agent runtime's emitEvent throws (after recording). */
  runtimeThrows?: boolean;
  /** Sees every logger call WITH its context (the record keeps only `level:namespace:message`). */
  onLog?: (level: string, ns: string, msg: string, ctx: unknown) => void;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// The task-context brief names the cwd (raw and JSON-escaped); its length varies by machine.
const CWD_FORMS = [JSON.stringify(process.cwd()).slice(1, -1), process.cwd()];
const scrub = (s: string) => CWD_FORMS.reduce((out, cwd) => out.split(cwd).join("<CWD>"), s).replace(UUID, "<uuid>");
/** Head and tail of a long text: annotations (host notices, reminders, mirrors) land at the end. */
const clip = (s: string, n: number) => {
  const flat = scrub(s).replace(/\s+/g, " ");
  return flat.length > 2 * n ? `${flat.slice(0, n)}…${flat.slice(-n)}(${flat.length})` : flat;
};

function partLine(role: string, part: unknown): string {
  if (typeof part === "string") return `${role}:${JSON.stringify(clip(part, 80))}`;
  const p = part as Record<string, unknown>;
  switch (p.type) {
    case "text":
      return `${role}:text:${JSON.stringify(clip(String(p.text ?? ""), 80))}`;
    case "reasoning":
      return `${role}:reasoning:${String(p.text ?? "").length}`;
    case "tool-call":
      return `${role}:tool-call:${p.toolName}:${p.toolCallId}`;
    case "tool-result": {
      const out = p.output as { type?: string; value?: unknown } | undefined;
      const value = typeof out?.value === "string" ? out.value : JSON.stringify(out?.value ?? null);
      return `${role}:tool-result:${p.toolName}:${p.toolCallId}:${JSON.stringify(clip(value, 60))}`;
    }
    default:
      return `${role}:${String(p.type)}`;
  }
}

/** One line per prompt part, so a moved annotation or elision shows as a line diff. */
export function promptLines(call: LanguageModelV3CallOptions): string[] {
  const lines: string[] = [];
  for (const m of call.prompt ?? []) {
    const content = (m as { content: unknown }).content;
    if (typeof content === "string") lines.push(partLine(m.role, content));
    else for (const part of content as unknown[]) lines.push(partLine(m.role, part));
  }
  return lines;
}

function captureRuntimeEvents(throws: boolean): { events: string[]; snapshot: () => string[]; restore: () => void } {
  const g = globalThis as Record<string, unknown>;
  const previous = g.__muonroiAgentRuntime;
  const events: string[] = [];
  let tokens: { first: number; last: number; text: string } | null = null;
  const flushTokens = () => {
    if (tokens) events.push(`llm-token[${tokens.first}..${tokens.last}]:${JSON.stringify(tokens.text)}`);
    tokens = null;
  };
  g.__muonroiAgentRuntime = {
    emitEvent: (e: Record<string, unknown>) => {
      if (e.kind === "llm-token") {
        const idx = Number(e.tokenIndex);
        if (tokens && tokens.last + 1 === idx) {
          tokens.last = idx;
          tokens.text += String(e.delta);
        } else {
          flushTokens();
          tokens = { first: idx, last: idx, text: String(e.delta) };
        }
        if (throws) throw new Error("runtime emit fixture failure");
        return;
      }
      flushTokens();
      if (e.kind === "llm-done") events.push(`llm-done:chars=${e.totalChars}:finish=${e.finishReason}`);
      else if (e.kind === "toast") events.push(`toast:${e.level}:${e.text}`);
      else events.push(String(e.kind));
      if (throws) throw new Error("runtime emit fixture failure");
    },
  };
  return {
    events,
    snapshot: () => {
      flushTokens();
      return [...events];
    },
    restore: () => {
      flushTokens();
      g.__muonroiAgentRuntime = previous;
    },
  };
}

function withEnv(vars: Record<string, string> | undefined): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars ?? {})) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const realDrainWorkerStream = streamDrain.drainWorkerStream;

/**
 * Runs ONE runStream call and returns its golden record, taken when runStream returns.
 *
 * The AI SDK keeps running after runStream returns from an aborted or broken-off stream call
 * (its step loop and onFinish are not cancelled with the consumer): a failing-tool-loop worker
 * emits llm-done (and on fast POSIX runners a refused next-step tool call) AFTER the return.
 * Those late writes used to land in the NEXT golden's capture (ci-matrix ubuntu/macos). So the
 * record is copied at return, then the run waits for every stream call's `finishReason` to
 * settle — the SDK's own completion — with this run's spies still installed, and only then
 * restores them. What happens after the return is not part of the record: its timing differs
 * by platform.
 */
export async function runWorkerGolden(s: WorkerScenario): Promise<WorkerGolden> {
  const handle = s.model ? null : createMockModel({ stream: s.rounds ?? [] });
  const model = s.model ?? handle?.model;
  const logs: string[] = [];
  const interactions: string[] = [];
  const activity: string[] = [];
  const recorded: unknown[] = [];
  const callIds: string[] = [];
  const streams: Array<{ finishReason: PromiseLike<unknown> }> = [];
  const spies = [
    vi.spyOn(logger, "file").mockImplementation((level, ns, msg, ctx) => {
      logs.push(`${level}:${ns}:${scrub(msg)}`);
      s.onLog?.(level, ns, msg, ctx);
    }),
    ...(["debug", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(logger, level).mockImplementation(((ns: string, msg: string, ctx?: unknown) => {
        logs.push(`${level}:${ns}:${scrub(msg)}`);
        s.onLog?.(level, ns, msg, ctx);
      }) as never),
    ),
    vi.spyOn(loggerModule, "appendDiagnostic").mockImplementation((level, ns, msg) => {
      logs.push(`diag:${level}:${ns}:${scrub(msg)}`);
      return true;
    }),
    vi.spyOn(interactionLog, "logInteraction").mockImplementation((_sid, type, meta) => {
      const step = (meta?.data as { stepIndex?: unknown } | undefined)?.stepIndex;
      interactions.push(
        `${type}${meta?.eventSubtype ? `/${meta.eventSubtype}` : ""}${step === undefined ? "" : `#${step}`}`,
      );
      if (type === s.interactionThrowsOn) throw new Error("interaction log fixture failure");
    }),
    vi.spyOn(eeIntercept, "getDefaultEEClient").mockReturnValue({
      extract: async () => null,
    } as unknown as ReturnType<typeof eeIntercept.getDefaultEEClient>),
    // Keeps each stream call's result so the run can wait for the SDK to finish (see below).
    vi.spyOn(streamDrain, "drainWorkerStream").mockImplementation((env, st, stream, guards) => {
      streams.push(stream as unknown as { finishReason: PromiseLike<unknown> });
      return realDrainWorkerStream(env, st, stream, guards);
    }),
  ];
  const deps = {
    resolveModelForTask: vi.fn(),
    getModelId: () => "mock-model",
    getProviderId: () => "mock",
    getBash: vi.fn(),
    getMaxToolRounds: () => 50,
    getMaxTokens: () => 4096,
    isBatchApiEnabled: () => false,
    getCrossTurnDedup: () => undefined,
    getReadBudget: () => undefined,
    recordUsage: (usage: Record<string, unknown>, source: string, modelId?: string) => {
      recorded.push({
        source,
        modelId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
      });
    },
    setCurrentCallId: (id: string) => callIds.push(scrub(id)),
    setLastProviderOptionsShape: vi.fn(),
    getSessionId: () => s.sessionId,
    runTaskRequestBatch: vi.fn(),
  } as unknown as StreamRunnerDeps;
  const childBash = { getCwd: () => process.cwd() } satisfies Pick<PreparedSubAgentCall["childBash"], "getCwd">;
  const prepared = {
    request: WORKER_REQUEST,
    agentKey: "general",
    childMode: "yolo",
    childBash,
    childRuntime: {
      model,
      modelId: "mock-model",
      modelInfo: { id: "mock-model", provider: "deepseek", contextWindow: 128_000, ...s.modelInfo },
    },
    childSystem: "you are a sub-agent",
    childMessages: [{ role: "user", content: "go" }],
    childTools: s.tools ?? {},
    initialDetail: "starting",
    lastActivity: "starting",
    maxSteps: 40,
    useBatchApi: false,
    ...s.prepared,
  } as unknown as PreparedSubAgentCall;
  const runner = new StreamRunner(deps);
  const progress = s.progress ? { text: "", toolCalls: 0 } : undefined;
  const capture = captureRuntimeEvents(s.runtimeThrows === true);
  const restoreEnv = withEnv(s.env);
  let undo: (() => void) | undefined;
  let record: WorkerGolden;
  try {
    undo = s.before?.();
    const results: unknown[] = [];
    for (let i = 0; i < (s.repeat ?? 1); i++) {
      try {
        const out = await runner.runStream(
          prepared,
          (detail) => {
            activity.push(scrub(detail));
            s.onActivity?.(detail);
          },
          s.signal,
          progress,
        );
        results.push(progress ? { ...out, progress: { ...progress } } : out);
      } catch (err) {
        const e = err as Error;
        results.push(`throw:${e?.name}:${scrub(String(e?.message))}`);
      }
    }
    const calls = (handle?.calls ??
      (model?.doStreamCalls as LanguageModelV3CallOptions[] | undefined) ??
      []) as LanguageModelV3CallOptions[];
    record = {
      result: s.repeat ? results : results[0],
      activity: [...activity],
      logs: [...logs],
      interactions: [...interactions],
      events: capture.snapshot(),
      prompts: calls.map((c) => ({
        tools: c.tools?.length ?? 0,
        ...(c.maxOutputTokens === undefined ? {} : { maxOutputTokens: c.maxOutputTokens }),
        ...(c.temperature === undefined ? {} : { temperature: c.temperature }),
        ...(c.providerOptions === undefined ? {} : { providerOptions: JSON.stringify(c.providerOptions) }),
        lines: promptLines(c),
      })),
      usage: { recorded: [...recorded], billed: (runner as unknown as { billedUsage?: unknown }).billedUsage },
      callIds: [...callIds],
    };
    // Barrier: the SDK's completion of every stream call (rejects on abort; both settle).
    await Promise.allSettled(streams.map((r) => Promise.resolve(r.finishReason)));
  } finally {
    undo?.();
    restoreEnv();
    capture.restore();
    for (const spy of spies) spy.mockRestore();
  }
  return record;
}
