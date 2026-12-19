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
 *
 * The phase-2 split of executeToolEngine moves this code between modules; these
 * records must stay byte-identical across every move commit.
 */
import type { StreamChunks } from "../../agent-harness/mock-model.js";
import type { StreamChunk as EngineChunk } from "../../types/index.js";
import { createHarness, type Harness, interactionEvents } from "./conversation-alignment-harness.js";

export interface GoldenRun {
  transcript: string[];
  events: string[];
  interactions: string[];
  agentCalls: number;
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
function captureRuntimeEvents(): { events: string[]; restore: () => void } {
  const g = globalThis as Record<string, unknown>;
  const previous = g.__muonroiAgentRuntime;
  const events: string[] = [];
  g.__muonroiAgentRuntime = {
    emitEvent: (e: { kind?: string; attempt?: number; errorName?: string; errorMessage?: string; text?: string }) => {
      if (e.kind === "stream-retry") events.push(`stream-retry#${e.attempt}:${e.errorName}:${e.errorMessage}`);
      else if (e.kind === "toast") events.push(`toast:${e.text}`);
    },
  };
  return {
    events,
    restore: () => {
      g.__muonroiAgentRuntime = previous;
    },
  };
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
 * Runs ONE user message through a fresh harness and returns its golden record.
 * `before` runs after the harness exists and before the turn (spies, globals);
 * its return value runs after the turn, in `finally`.
 */
export async function runGolden(
  opts: HarnessOptions & { message?: string; before?: (h: Harness) => (() => void) | undefined },
): Promise<GoldenRun> {
  const h = await createHarness(opts);
  const capture = captureRuntimeEvents();
  let undo: (() => void) | undefined;
  try {
    undo = opts.before?.(h);
    const chunks = (await h.run(opts.message ?? "please read fixture.txt and report")) as EngineChunk[];
    const agentCalls = h.mock.calls.filter((c) => (c.tools?.length ?? 0) > 0).length;
    const interactions = interactionEvents(h.agent)
      .filter((e) => PINNED_INTERACTIONS.has(e.type))
      .map((e) => (e.subtype ? `${e.type}/${e.subtype}` : e.type));
    return { transcript: toTranscript(chunks, h.env.home), events: capture.events, interactions, agentCalls };
  } finally {
    undo?.();
    capture.restore();
    await h.dispose();
  }
}

/** A provider that accepts the request and never sends a byte (see mock-model `stall`). */
export const stallRound = (ms: number) => [{ type: "stall", stallMs: ms }] as unknown as StreamChunks;
