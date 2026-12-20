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
 * Every promptLines entry ends with ` #<sha8>` of that one scrubbed message, so a
 * mismatching request sha names the message that changed. `payloadText(calls, scrub)`
 * renders the full scrubbed system + user text for a text snapshot, and
 * MUONROI_GOLDEN_DUMP_DIR=<dir> writes every run's full scrubbed payload there.
 *
 * Environment-dependent request content (see payloadScrubber) is normalized, so the
 * records match on every OS / temp dir / timezone / checkout path.
 *
 * The phase-2 split of executeToolEngine moves this code between modules; these
 * records must stay byte-identical across every move commit.
 */
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import type { StreamChunks } from "../../agent-harness/mock-model.js";
import { getDatabase } from "../../storage/db.js";
import type { StreamChunk as EngineChunk } from "../../types/index.js";
import { MODE_PROMPTS } from "../prompts.js";
import { createHarness, type Harness, interactionEvents } from "./conversation-alignment-harness.js";

export interface GoldenRun {
  transcript: string[];
  events: string[];
  interactions: string[];
  /**
   * The soft step-ceiling crossings (`f6_synthesis` rows with outcome
   * `ceiling_crossed_softly`), kept apart from `interactions`: they are logged
   * from the SDK's between-step `stopWhen` (tool-engine-stop-when.ts), which runs
   * concurrently with the engine's stream consumer that logs the tool rows, so
   * their position among those rows depends on scheduling (ci-matrix on
   * 8c599d8e logged one a row before the step's tool_call on all 3 OSes, local
   * runs a row after). Present only when the run crossed the ceiling.
   */
  ceilingCrossings?: string[];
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

/** `text` raw and JSON-escaped up to three levels (a string inside a message inside the request). */
function escapedForms(text: string): string[] {
  const forms = [text];
  for (let escaped = text, i = 0; i < 3; i++) forms.push((escaped = JSON.stringify(escaped).slice(1, -1)));
  return forms;
}

/**
 * The agent-mode ENVIRONMENT block (prompts.ts buildEnvironmentBlock), with and without
 * its shell rules, exactly as this process built it: OS + platform, shell kind, the
 * checkout directory (process.cwd() when prompts.ts loaded), the project stack detected
 * there, and the platform / shell specific rules. Read back from MODE_PROMPTS.plan,
 * which embeds the full block between its header line and "TOOLS:".
 */
function environmentBlocks(): string[] {
  const plan = MODE_PROMPTS.plan;
  const start = plan.indexOf("ENVIRONMENT:\n");
  const end = plan.indexOf("\n\nTOOLS:", start);
  if (start < 0 || end < 0) throw new Error("[engine-transcript] ENVIRONMENT block not found in MODE_PROMPTS.plan");
  const full = plan.slice(start, end);
  const rules = full.indexOf("\n\nShell rules for the bash tool:");
  return rules < 0 ? [full] : [full, full.slice(0, rules)];
}

/**
 * Replaces every value that differs between two runs of the same scenario, or between
 * machines: the ENVIRONMENT block (<ENVIRONMENT>), the temp HOME in every spelling the
 * OS hands out (as created, `/` separators, realpath — macOS /private/var, Windows
 * 8.3 vs long names — and JSON-escaped), the model id, the temp-run dir, ISO times,
 * UUIDs, 32-hex keys (promptCacheKey) and the token estimates in compaction notes
 * (`~N of W tokens`, `~N estimated prompt tokens`: N counts the raw chars of those
 * paths and of the ENVIRONMENT block, so it differs by machine).
 */
export function payloadScrubber(home: string, modelId: string): (s: string) => string {
  const spellings = new Set([home, home.replace(/\\/g, "/")]);
  for (const resolve of [realpathSync, realpathSync.native]) {
    try {
      const real = resolve(home);
      spellings.add(real);
      spellings.add(real.replace(/\\/g, "/"));
    } catch (err) {
      console.error(`[engine-transcript] realpath of the golden HOME failed: ${(err as Error)?.message}`);
    }
  }
  const homes = [...new Set([...spellings].flatMap(escapedForms))].sort((a, b) => b.length - a.length);
  const environments = environmentBlocks()
    .flatMap(escapedForms)
    .sort((a, b) => b.length - a.length);
  return (s: string) => {
    let out = s;
    for (const env of environments) out = out.split(env).join("<ENVIRONMENT>");
    for (const h of homes) out = out.split(h).join("<HOME>");
    return out
      .split(modelId)
      .join("<MODEL>")
      .replace(/muonroi-test-run-[A-Za-z0-9]+/g, "<RUN>")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TIME>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
      .replace(/\b[0-9a-f]{32}\b/g, "<HEX32>")
      .replace(/~\d+ of (\d+) tokens/g, "~<EST> of $1 tokens")
      .replace(/~\d+ estimated prompt tokens/g, "~<EST> estimated prompt tokens");
  };
}

/** Short sha of one scrubbed value. */
const sha8 = (value: unknown, scrub: (s: string) => string) =>
  createHash("sha256")
    .update(scrub(JSON.stringify(value)))
    .digest("hex")
    .slice(0, 8);

const clip = (s: string, head: number, tail: number) =>
  s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…(${s.length})…${s.slice(-tail)}`;

/** One line per prompt message: role, cache marker, then each part (text clipped head + tail). */
function promptLines(prompt: LanguageModelV3CallOptions["prompt"], scrub: (s: string) => string): string[] {
  return prompt.map((m, i) => {
    const marker = m.providerOptions ? ` providerOptions=${JSON.stringify(m.providerOptions)}` : "";
    const id = ` #${sha8(m, scrub)}`;
    if (m.role === "system") return `${i} system(${scrub(m.content).length} chars)${marker}${id}`;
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
    return `${i} ${m.role}${marker}: ${parts.join(" | ")}${id}`;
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

/**
 * The full scrubbed system messages and user text of the FIRST agent round: the part of a
 * request that carries the session / environment context. Snapshotted as text so an
 * environment leak shows up as a readable diff, not only as a different sha.
 */
export function payloadText(calls: ReadonlyArray<LanguageModelV3CallOptions>, scrub: (s: string) => string): string {
  const first = calls.find((c) => (c.tools?.length ?? 0) > 0);
  if (!first) return "";
  const out: string[] = [];
  first.prompt.forEach((m, i) => {
    if (m.role === "system") out.push(`=== ${i} system`, scrub(m.content));
    else if (m.role === "user")
      for (const p of m.content) if (p.type === "text") out.push(`=== ${i} user text`, scrub(p.text));
  });
  return `${out.join("\n")}\n`;
}

/** MUONROI_GOLDEN_DUMP_DIR=<dir>: every run's full scrubbed request payloads, for diffing two machines. */
function dumpPayloads(calls: ReadonlyArray<LanguageModelV3CallOptions>, scrub: (s: string) => string, name: string) {
  const dir = process.env.MUONROI_GOLDEN_DUMP_DIR;
  if (!dir) return;
  const payloads = calls
    .filter((c) => (c.tools?.length ?? 0) > 0)
    .map((c) => ({
      prompt: c.prompt,
      tools: (c.tools ?? []).map((t) => t.name),
      toolChoice: c.toolChoice,
      providerOptions: c.providerOptions,
      maxOutputTokens: c.maxOutputTokens,
      temperature: c.temperature,
    }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name.replace(/[^a-z0-9.-]+/gi, "_")}.json`), scrub(JSON.stringify(payloads, null, 1)));
}

/** The f6_synthesis outcome stopWhen logs when a turn first crosses its step ceiling. */
const CEILING_CROSSED = "ceiling_crossed_softly";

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
    /** With `payload`: receives the payloadText of the run (see payloadText). */
    onPayloadText?: (text: string) => void;
    /** With `payload` and MUONROI_GOLDEN_DUMP_DIR: the dump file name. */
    dumpName?: string;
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
    const pinned = interactionEvents(h.agent).filter((e) => PINNED_INTERACTIONS.has(e.type));
    const crossing = (e: { type: string; meta: string }) =>
      e.type === "f6_synthesis" && (JSON.parse(e.meta || "{}") as { outcome?: unknown }).outcome === CEILING_CROSSED;
    const interactions = pinned.filter((e) => !crossing(e)).map((e) => (e.subtype ? `${e.type}/${e.subtype}` : e.type));
    const ceilingCrossings = pinned
      .filter(crossing)
      .map((e) => `${CEILING_CROSSED}@step${(JSON.parse(e.meta) as { stepAtCrossing?: unknown }).stepAtCrossing}`);
    const run: GoldenRun = {
      transcript: toTranscript(chunks, h.env.home),
      events: capture.events,
      interactions,
      ...(ceilingCrossings.length > 0 ? { ceilingCrossings } : {}),
      agentCalls,
    };
    if (!opts.payload) return run;
    const scrub = payloadScrubber(h.env.home, h.modelId);
    opts.onPayloadText?.(payloadText(h.mock.calls, scrub));
    dumpPayloads(h.mock.calls, scrub, opts.dumpName ?? h.modelId);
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
