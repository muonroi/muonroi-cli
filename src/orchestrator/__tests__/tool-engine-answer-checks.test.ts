/**
 * tool-engine-answer-checks.test.ts — the advisory notes finalizeResponse adds to a final
 * answer are persisted the way they are shown. The TUI re-renders the transcript from the
 * persisted messages when the turn ends (tool-engine-finalize.ts, output-limit notice), so
 * a note that is only streamed vanishes from the answer at turn end. Real grounding and
 * verification checkers; no mocks of the checks.
 */

import type { ModelMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { type FinalizeContext, finalizeResponse } from "../tool-engine-finalize.js";
import type { AttemptState, StreamCallState, TurnState } from "../tool-engine-state.js";
import { __resetVerificationLedger } from "../verification-claims.js";

// A count the tool output never mentions: the grounding check flags it.
const ANSWER = "I checked the module: there are 67 tests in the suite and all tests pass.";

function setup() {
  const persisted: ModelMessage[][] = [];
  const turn = {
    runtime: { modelId: "fixture-model" },
    modelInfo: undefined,
    attemptedOverflowRecovery: false,
    outputLimitContinuations: 0,
    remainingMainSteps: 10,
    emptyFinalRecoveries: 0,
  } as unknown as TurnState;
  const attempt = {
    assistantText: ANSWER,
    streamOk: false,
    retryEmptyFinal: false,
    finalAnswerFailed: false,
    activeToolCalls: [],
  } as unknown as AttemptState;
  const stream = {
    responseToolCalled: false,
    _lastFinishReason: "stop",
    _outputLimitAction: "none",
    _dispatchEndTurn: null,
  } as unknown as StreamCallState;
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "g1", toolName: "read_file", input: {} }] },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "g1", toolName: "read_file", output: { type: "text", value: "x" } }],
    },
    { role: "assistant", content: [{ type: "text", text: ANSWER }] },
  ];
  const cx = {
    deps: {
      session: null,
      messages: [],
      executionRole: "worker",
      appendCompletedTurn: (_u: unknown, msgs: ModelMessage[]) => persisted.push(msgs),
    },
    signal: new AbortController().signal,
    userModelMessage: { role: "user", content: "how many tests?" },
    result: { response: Promise.resolve({ messages }) },
    turnModelId: "fixture-model",
    outputLimitContinuationCap: 2,
    turnMaxOutputTokensParam: { maxOutputTokens: 1000 },
    isChitchat: false,
    taskContext: { working: { snapshot: () => ({}) }, completionFacts: () => null },
    pilCtx: {},
  } as unknown as FinalizeContext;
  return { turn, attempt, stream, cx, persisted };
}

async function shown(gen: AsyncGenerator<StreamChunk, unknown, unknown>) {
  let text = "";
  let r = await gen.next();
  while (!r.done) {
    if (r.value.type === "content") text += r.value.content ?? "";
    r = await gen.next();
  }
  return text;
}

const lastAssistantText = (msgs: ModelMessage[]) => {
  const last = [...msgs].reverse().find((m) => m.role === "assistant");
  const c = last?.content;
  return typeof c === "string" ? c : (c as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("");
};

beforeEach(() => {
  __resetVerificationLedger();
  for (const level of ["warn", "error"] as const) vi.spyOn(logger, level).mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("finalizeResponse advisory notes", () => {
  it("persists every note it shows, the grounding footnote included", async () => {
    const s = setup();
    const notes = await shown(finalizeResponse(s.turn, s.attempt, s.stream, s.cx));
    expect(notes).toMatch(/67 tests/); // grounding footnote
    expect(notes).toMatch(/tests pass/); // verification footer
    expect(s.persisted).toHaveLength(1);
    expect(lastAssistantText(s.persisted[0]!)).toBe(ANSWER + notes);
    expect(s.attempt.assistantText).toBe(ANSWER + notes);
  });
});
