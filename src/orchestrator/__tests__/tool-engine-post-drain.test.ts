/**
 * tool-engine-post-drain.test.ts — behaviour of runPostDrainTransitions against the REAL
 * AI SDK `streamText` result, not a fixture. In ai@6 `result.response.messages` holds only
 * the messages generated during the call (node_modules/ai/dist/index.d.ts, `response`
 * docs; runtime: `[...recordedResponseMessages, ...stepMessages]`), never the prompt
 * history — so a graft must append all of them, whatever the history length.
 */

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { type ModelMessage, simulateReadableStream, stepCountIs, streamText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { __resetCouncilConveneForTests, hasPendingCouncilConvene, requestCouncilConvene } from "../council-request.js";
import type { FinalizeContext } from "../tool-engine-finalize.js";
import { runPostDrainTransitions } from "../tool-engine-post-drain.js";
import type { AttemptState, StreamCallState, TurnState } from "../tool-engine-state.js";

vi.mock("../tool-engine-council.js", async (original) => {
  const real = await original<typeof import("../tool-engine-council.js")>();
  return {
    ...real,
    // biome-ignore lint/correctness/useYield: the fixture council streams nothing
    runConveneCouncil: async function* () {
      return { synthesis: "FIXTURE_SYNTHESIS", spliceValue: "FIXTURE_SYNTHESIS" };
    },
  };
});

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/** One model step that calls `toolName` once. */
function toolCallModel(id: string, toolName: string) {
  const prompts: unknown[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options.prompt);
      const chunks: LanguageModelV3StreamPart[] =
        prompts.length === 1
          ? [
              { type: "stream-start", warnings: [] },
              { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify({ reason: "tradeoff" }) },
              { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: USAGE },
            ]
          : [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "phase 2 answer" },
              { type: "text-end", id: "t" },
              { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE },
            ];
      return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) };
    },
  });
  return { model, prompts };
}

const tools = {
  convene_council: tool({
    inputSchema: z.object({ reason: z.string().optional() }),
    execute: async ({ reason }, { toolCallId }) => {
      requestCouncilConvene(reason ?? null, toolCallId);
      return "Council convening — placeholder";
    },
  }),
  read_file: tool({
    inputSchema: z.object({ reason: z.string().optional() }),
    execute: async () => "file contents",
  }),
};

/** Runs one real streamText step over `history` and drains it, like runStreamAttempt. */
async function drainedStep(history: ModelMessage[], id: string, toolName: string) {
  const { model, prompts } = toolCallModel(id, toolName);
  const result = streamText({ model, messages: history, tools, stopWhen: stepCountIs(1) });
  for await (const _part of result.fullStream) {
    // drain
  }
  return { result, model, prompts };
}

function setup(history: ModelMessage[], result: unknown, turnOver: Partial<TurnState> = {}, phase1 = false) {
  const messages = [...history];
  const appended: ModelMessage[] = [];
  const deps = {
    session: null,
    messages,
    conversation: {
      append: (m: ModelMessage) => {
        appended.push(m);
        messages.push(m);
      },
    },
    appendCompletedTurn: () => {},
    discardAbortedTurn: () => {},
  };
  const turn = {
    conveneRunsThisTurn: 0,
    stepRouterPhase: phase1 ? "phase1" : undefined,
    remainingMainSteps: 10,
    ...turnOver,
  } as unknown as TurnState;
  const attempt = { phase1HadToolCalls: phase1, _pendingStructuredResponse: null } as unknown as AttemptState;
  const stream = { responseToolCalled: false, _responseToolEmitCount: 0 } as unknown as StreamCallState;
  const cx = {
    deps,
    signal: new AbortController().signal,
    observer: undefined,
    userModelMessage: history[history.length - 1],
    userMessage: "question",
    pilCtx: { scopeKind: "repo" },
    result,
    COUNCIL_MAX_CONVENES_PER_TURN: 1,
  } as unknown as FinalizeContext;
  return { turn, attempt, stream, cx, messages, appended };
}

async function drain(gen: AsyncGenerator<StreamChunk, unknown, unknown>) {
  let r = await gen.next();
  while (!r.done) r = await gen.next();
  return r.value;
}

type Part = { type?: string; toolCallId?: string };
const parts = (m: ModelMessage): Part[] => (Array.isArray(m.content) ? (m.content as Part[]) : []);

/** Every tool-result follows its assistant tool-call, and every tool-call has a later result. */
function pairingErrors(history: ModelMessage[]): string[] {
  const errors: string[] = [];
  history.forEach((m, i) => {
    for (const p of parts(m)) {
      if (m.role === "tool" && p.type === "tool-result") {
        const called = history
          .slice(0, i)
          .some(
            (a) =>
              a.role === "assistant" && parts(a).some((q) => q.type === "tool-call" && q.toolCallId === p.toolCallId),
          );
        if (!called) errors.push(`tool-result ${p.toolCallId} has no preceding tool-call`);
      }
      if (m.role === "assistant" && p.type === "tool-call") {
        const answered = history
          .slice(i + 1)
          .some(
            (t) => t.role === "tool" && parts(t).some((q) => q.type === "tool-result" && q.toolCallId === p.toolCallId),
          );
        if (!answered) errors.push(`tool-call ${p.toolCallId} has no later tool-result`);
      }
    }
  });
  return errors;
}

const user = (text: string): ModelMessage => ({ role: "user", content: text });
const histories: Array<[string, ModelMessage[]]> = [
  ["a 1-message history", [user("question")]],
  ["a 3-message history", [user("earlier"), { role: "assistant", content: "earlier answer" }, user("question")]],
];

beforeEach(() => {
  __resetCouncilConveneForTests();
  for (const level of ["warn", "error"] as const) vi.spyOn(logger, level).mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetCouncilConveneForTests();
});

describe("runPostDrainTransitions history graft (real streamText)", () => {
  it.each(histories)("grafts the convene tool-call and its spliced result after %s", async (_label, history) => {
    const { result } = await drainedStep(history, "cv1", "convene_council");
    expect(hasPendingCouncilConvene()).toBe(true);
    const s = setup(history, result);
    expect(await drain(runPostDrainTransitions(s.turn, s.attempt, s.stream, s.cx))).toEqual({ kind: "restart" });
    expect(s.appended.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(JSON.stringify(s.appended[1])).toContain("FIXTURE_SYNTHESIS");
    expect(pairingErrors(s.messages)).toEqual([]);
  });

  it.each(histories)("grafts the loop-guard suggestion with its tool-call after %s", async (_label, history) => {
    const { result } = await drainedStep(history, "cv2", "convene_council");
    const s = setup(history, result, { conveneRunsThisTurn: 1 });
    expect(await drain(runPostDrainTransitions(s.turn, s.attempt, s.stream, s.cx))).toEqual({ kind: "restart" });
    expect(s.appended.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(JSON.stringify(s.appended[1])).toContain("The council already convened this turn");
    expect(pairingErrors(s.messages)).toEqual([]);
  });

  it.each(histories)("hands SAMR phase 1 to phase 2 with paired tool messages after %s", async (_label, history) => {
    const { result } = await drainedStep(history, "s1", "read_file");
    const s = setup(history, result, {}, true);
    expect(await drain(runPostDrainTransitions(s.turn, s.attempt, s.stream, s.cx))).toEqual({ kind: "restart" });
    expect(s.turn.stepRouterPhase).toBe("phase2");
    expect(s.appended.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(pairingErrors(s.messages)).toEqual([]);
    // Phase 2 runs on the grafted history: the SDK accepts it and the model reads the
    // phase-1 tool result (a dangling tool-call throws AI_MissingToolResultsError).
    const phase2 = toolCallModel("unused", "read_file");
    phase2.prompts.push("skip the tool round");
    const r2 = streamText({ model: phase2.model, messages: s.messages, tools });
    expect(await r2.text).toBe("phase 2 answer");
    expect(JSON.stringify(phase2.prompts[1])).toContain("file contents");
  });
});

describe("runPostDrainTransitions convene request lifetime", () => {
  it("drops the convene request when the step's response cannot be read", async () => {
    // The convene tool ran (request queued), then the provider stream failed: the
    // response promise rejects and there are no messages to match the request to.
    requestCouncilConvene("tradeoff", "cv9");
    const model = new MockLanguageModelV3({
      doStream: async () => {
        throw new Error("fixture provider failure");
      },
    });
    const result = streamText({ model, messages: [user("question")], tools, stopWhen: stepCountIs(1) });
    for await (const _part of result.fullStream) {
      // drain (the error arrives as an error part)
    }
    const s = setup([user("question")], result);
    expect(await drain(runPostDrainTransitions(s.turn, s.attempt, s.stream, s.cx))).toEqual({ kind: "next" });
    // A request left queued ends the first step of every later turn: dynamicStopWhen
    // returns true while one is pending (tool-engine-stop-when.ts).
    expect(hasPendingCouncilConvene()).toBe(false);
  });
});

describe("runPostDrainTransitions aborted turn with a buffered structured answer", () => {
  it.each([
    ["with a session", { id: "fixture-session" }],
    ["without a session", null],
  ])("persists the answer once %s, then discards the aborted turn", async (_label, session) => {
    const s = setup([user("question")], {});
    const calls: string[] = [];
    Object.assign(s.cx.deps, {
      session,
      appendCompletedTurn: (_u: unknown, msgs: ModelMessage[]) => calls.push(`persist:${JSON.stringify(msgs)}`),
      discardAbortedTurn: () => calls.push("discard"),
    });
    Object.assign(s.cx, { signal: AbortSignal.abort() });
    Object.assign(s.attempt, { _pendingStructuredResponse: { taskType: "general", data: { response: "ANS" } } });
    expect(await drain(runPostDrainTransitions(s.turn, s.attempt, s.stream, s.cx))).toEqual({ kind: "end" });
    // Each appendCompletedTurn call writes rows (orchestrator.ts appendCompletedTurn):
    // a second call stores the same answer twice.
    expect(calls).toEqual(['persist:[{"role":"assistant","content":"ANS"}]', "discard"]);
  });
});
