/**
 * Golden-transcript helper for `executeToolEngine` (tool-engine.ts).
 *
 * Drives a REAL `Agent.processMessage` turn (temp HOME, real SQLite, mocked
 * language model — see conversation-alignment-harness.ts) and reduces what the
 * turn produced to a stable, comparable record:
 *   - `transcript`: the yielded StreamChunks, one line per chunk, consecutive
 *     content/reasoning deltas merged, the temp HOME replaced by `<HOME>`;
 *   - `events`: agent-runtime events (`stream-retry`, `toast`) without the
 *     randomised backoff delay;
 *   - `interactions`: `event_type[/subtype]` rows the turn logged;
 *   - `agentCalls`: provider calls that offered tools (the agent rounds).
 * With `payload: true` it also records what the engine SENT and what it reported:
 *   - `requests`: per agent round, a sha256 of the scrubbed request payload
 *     {prompt (incl. message-level providerOptions = cache markers), tool names in
 *     order, toolChoice, providerOptions, maxOutputTokens, temperature} plus
 *     `promptLines`, a readable one-line-per-message view of that prompt;
 *   - `usage`: the `usage` runtime events (engine recordUsage → agent sidechannel);
 *   - `llmDone`: the `llm-done` runtime events, correlation ids numbered;
 *   - `callIds`: the prepared-request rows' call ids (numbered in order of first
 *     appearance, shared with `llmDone`) and the agent's current call id after the turn.
 *
 * The phase-2 split of executeToolEngine moves this code between modules; these
 * records must stay byte-identical across every move commit.
 */
import { createHash } from "node:crypto";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import type { StreamChunks } from "../../agent-harness/mock-model.js";
import { getDatabase } from "../../storage/db.js";
import type { StreamChunk as EngineChunk } from "../../types/index.js";
import { createHarness, type Harness, interactionEvents } from "./conversation-alignment-harness.js";

export interface GoldenRun {
  transcript: string[];
  events: string[];
  interactions: string[];
  agentCalls: number;
  requests?: Array<{ sha: string; promptLines: string[] }>;
  usage?: string[];
  llmDone?: string[];
  callIds?: string[];
}

type HarnessOptions = Parameters<typeof createHarness>[0];

/** One line per chunk; merges streamed deltas so chunking differences do not matter. */
export function toTranscript(chunks: ReadonlyArray<EngineChunk>, home: string): string[] {
  const lines: string[] = [];
  const scrub = (s: string) => s.split(home).join("<HOME>");
  let pending: { kind: "content" | "reasoning"; text: string } | null = null;
  const flush = () => {
    if (pending) lines.push(`${pending.kind}:${JSON.stringify(scrub(pending.text))}`);
    pending = null;
  };
  for (const c of chunks) {
    if (c.type === "content" || c.type === "reasoning") {
      if (pending && pending.kind !== c.type) flush();
      pending ??= { kind: c.type, text: "" };
      pending.text += c.content ?? "";
      continue;
    }
    flush();
    switch (c.type) {
      case "tool_calls":
        lines.push(`tool_calls:${(c.toolCalls ?? []).map((t) => t.function.name).join(",")}`);
        break;
      case "tool_result":
        lines.push(`tool_result:${c.toolCall?.function.name}:${c.toolResult?.success ? "ok" : "fail"}`);
        break;
      case "error":
        lines.push(`error:${JSON.stringify(scrub(c.content ?? ""))}`);
        break;
      case "toast":
        lines.push(`toast:${c.toastLevel ?? ""}:${JSON.stringify(scrub(c.content ?? ""))}`);
        break;
      case "structured_response":
        lines.push(`structured_response:${c.structuredResponse?.taskType ?? ""}`);
        break;
      default:
        lines.push(c.type);
    }
  }
  flush();
  return lines;
}

/** Captures `__muonroiAgentRuntime.emitEvent` for the duration of a run. */
function captureRuntimeEvents(): {
  events: string[];
  usage: Array<Record<string, unknown>>;
  llmDone: Array<Record<string, unknown>>;
  restore: () => void;
} {
  const g = globalThis as Record<string, unknown>;
  const previous = g.__muonroiAgentRuntime;
  const events: string[] = [];
  const usage: Array<Record<string, unknown>> = [];
  const llmDone: Array<Record<string, unknown>> = [];
  g.__muonroiAgentRuntime = {
    emitEvent: (e: { kind?: string; attempt?: number; errorName?: string; errorMessage?: string; text?: string }) => {
      if (e.kind === "stream-retry") events.push(`stream-retry#${e.attempt}:${e.errorName}:${e.errorMessage}`);
      else if (e.kind === "toast") events.push(`toast:${e.text}`);
      else if (e.kind === "usage") usage.push(e as Record<string, unknown>);
      else if (e.kind === "llm-done") llmDone.push(e as Record<string, unknown>);
    },
  };
  return {
    events,
    usage,
    llmDone,
    restore: () => {
      g.__muonroiAgentRuntime = previous;
    },
  };
}

/** Replaces every value that differs between two runs of the same scenario. */
export function payloadScrubber(home: string, modelId: string): (s: string) => string {
  // The home path appears raw, with forward slashes, and JSON-escaped up to three
  // levels deep (a string inside a message inside the serialized request).
  const homes = [home, home.replace(/\\/g, "/")];
  for (let escaped = home, i = 0; i < 3; i++) homes.push((escaped = JSON.stringify(escaped).slice(1, -1)));
  return (s: string) => {
    let out = s;
    for (const h of [...new Set(homes)].sort((a, b) => b.length - a.length)) out = out.split(h).join("<HOME>");
    return out
      .split(modelId)
      .join("<MODEL>")
      .replace(/muonroi-test-run-[A-Za-z0-9]+/g, "<RUN>")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TIME>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
      .replace(/\b[0-9a-f]{32}\b/g, "<HEX32>");
  };
}

const clip = (s: string, head: number, tail: number) =>
  s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…(${s.length})…${s.slice(-tail)}`;

/** One line per prompt message: role, cache marker, then each part (text clipped head + tail). */
function promptLines(prompt: LanguageModelV3CallOptions["prompt"], scrub: (s: string) => string): string[] {
  return prompt.map((m, i) => {
    const marker = m.providerOptions ? ` providerOptions=${JSON.stringify(m.providerOptions)}` : "";
    if (m.role === "system") return `${i} system(${scrub(m.content).length} chars)${marker}`;
    const parts = (m.content as unknown as Array<Record<string, unknown>>).map((p) => {
      const pm = p.providerOptions ? ` providerOptions=${JSON.stringify(p.providerOptions)}` : "";
      if (p.type === "text" || p.type === "reasoning")
        return `${p.type}:${JSON.stringify(clip(scrub(String(p.text)), 60, 900))}${pm}`;
      if (p.type === "tool-call") return `tool-call:${p.toolName}#${p.toolCallId}${pm}`;
      if (p.type === "tool-result") {
        const out = clip(scrub(JSON.stringify(p.output)), 60, 900);
        return `tool-result:${p.toolName}#${p.toolCallId}:${out}${pm}`;
      }
      return `${String(p.type)}${pm}`;
    });
    return `${i} ${m.role}${marker}: ${parts.join(" | ")}`;
  });
}

/** sha256 of the scrubbed request payload + its readable prompt view, per agent round. */
export function requestRecords(
  calls: ReadonlyArray<LanguageModelV3CallOptions>,
  scrub: (s: string) => string,
): Array<{ sha: string; promptLines: string[] }> {
  return calls
    .filter((c) => (c.tools?.length ?? 0) > 0)
    .map((c) => {
      const payload = {
        prompt: c.prompt,
        tools: (c.tools ?? []).map((t) => t.name),
        toolChoice: c.toolChoice,
        providerOptions: c.providerOptions,
        maxOutputTokens: c.maxOutputTokens,
        temperature: c.temperature,
      };
      const sha = createHash("sha256")
        .update(scrub(JSON.stringify(payload)))
        .digest("hex")
        .slice(0, 16);
      return { sha, promptLines: promptLines(c.prompt, scrub) };
    });
}

/** Interaction rows worth pinning (call accounting and usage rows vary with timing). */
const PINNED_INTERACTIONS = new Set([
  "stream_retry",
  "error",
  "stall_rescue",
  "f6_synthesis",
  "text_tool_resteer",
  "tool_call",
  "tool_result",
]);

/**
 * Runs the user message(s) through a fresh harness and returns the golden record.
 * `before` runs after the harness exists and before the turn (spies, globals);
 * its return value runs after the turn, in `finally`. `payload: true` adds the
 * request / usage / call-id records (see the header).
 */
export async function runGolden(
  opts: HarnessOptions & {
    message?: string;
    messages?: string[];
    payload?: boolean;
    before?: (h: Harness) => (() => void) | undefined;
  },
): Promise<GoldenRun> {
  const h = await createHarness(opts);
  const capture = captureRuntimeEvents();
  let undo: (() => void) | undefined;
  try {
    undo = opts.before?.(h);
    const chunks: EngineChunk[] = [];
    for (const message of opts.messages ?? [opts.message ?? "please read fixture.txt and report"]) {
      chunks.push(...((await h.run(message)) as EngineChunk[]));
    }
    const agentCalls = h.mock.calls.filter((c) => (c.tools?.length ?? 0) > 0).length;
    const interactions = interactionEvents(h.agent)
      .filter((e) => PINNED_INTERACTIONS.has(e.type))
      .map((e) => (e.subtype ? `${e.type}/${e.subtype}` : e.type));
    const run: GoldenRun = {
      transcript: toTranscript(chunks, h.env.home),
      events: capture.events,
      interactions,
      agentCalls,
    };
    if (!opts.payload) return run;
    const scrub = payloadScrubber(h.env.home, h.modelId);
    const ids = new Map<string, string>();
    const callId = (id: unknown) => {
      const key = String(id ?? "");
      if (key === "") return '""';
      if (!ids.has(key)) ids.set(key, `#${ids.size + 1}`);
      return ids.get(key) as string;
    };
    const prepared = getDatabase()
      .prepare(
        "SELECT metadata_json FROM interaction_logs WHERE session_id = ? AND event_type = 'prompt_breakdown' AND event_subtype = 'prepared' ORDER BY id",
      )
      .all(h.agent.getSessionId()) as Array<{ metadata_json: string }>;
    const callIds = prepared.map((row) => {
      const d = JSON.parse(row.metadata_json) as { callId?: string; requestPhase?: string; stepNumber?: number };
      return `prepared ${callId(d.callId)} ${d.requestPhase} step=${d.stepNumber}`;
    });
    const llmDone = capture.llmDone.map(
      (e) => `llm-done ${callId(e.correlationId)} chars=${e.totalChars} finish=${e.finishReason}`,
    );
    callIds.push(`current-after-turn ${callId((h.agent as unknown as { _currentCallId?: string })._currentCallId)}`);
    return {
      ...run,
      requests: requestRecords(h.mock.calls, scrub),
      usage: capture.usage.map(
        (e) => `${e.source} ${scrub(String(e.model))} in=${e.inputTokens} out=${e.outputTokens}`,
      ),
      llmDone,
      callIds,
    };
  } finally {
    undo?.();
    capture.restore();
    await h.dispose();
  }
}

/** A provider that accepts the request and never sends a byte (see mock-model `stall`). */
export const stallRound = (ms: number) => [{ type: "stall", stallMs: ms }] as unknown as StreamChunks;
