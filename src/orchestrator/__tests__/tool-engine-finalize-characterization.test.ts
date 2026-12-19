/**
 * tool-engine-finalize-characterization.test.ts — pins the CURRENT behaviour of the
 * three post-drain phases (`runPostDrainTransitions`, `finalizeResponse`,
 * `runAttemptEpilogue`) before tool-engine-finalize.ts is split by responsibility
 * (docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md). Coverage at
 * e3755b00 left these paths unexercised by the engine goldens: the convene discard /
 * read failure / splice miss / loop guard, the SAMR graft, the structured-answer
 * persist + dedup + abort, F6 skip / blank / markup-failure arms, the grounding and
 * host-check footers, the pattern-loop / empty-final / output-limit / DSML-intent
 * re-entries, the JSON fallback, route feedback and the stop notices.
 *
 * Each test drives one phase with fake turn / attempt / stream state and a fake
 * FinalizeContext, and snapshots the yielded chunks, the outcome, every side effect
 * (conversation appends, persisted turns, logs, events, hooks) and the state fields
 * the phase writes. Checker modules, forcedFinalize, logInteraction, route feedback
 * and the council runner are mocked so the record is deterministic.
 */

import type { ModelMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolCallMarkupLeakError } from "../../providers/tool-markup-guard.js";
import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { __resetCouncilConveneForTests, hasPendingCouncilConvene, requestCouncilConvene } from "../council-request.js";
import { runAttemptEpilogue } from "../tool-engine-epilogue.js";
import { type FinalizeContext, finalizeResponse } from "../tool-engine-finalize.js";
import { runPostDrainTransitions } from "../tool-engine-post-drain.js";
import type { AttemptState, StreamCallState, TurnState } from "../tool-engine-state.js";

const h = vi.hoisted(() => ({
  trace: [] as string[],
  forcedFinalize: (async () => ({ text: "" })) as (opts: unknown) => Promise<{ text: string }>,
  spliceMiss: false,
  synthesis: "FIXTURE_SYNTHESIS",
}));

vi.mock("../../storage/index.js", async (original) => ({
  ...(await original<typeof import("../../storage/index.js")>()),
  logInteraction: (_sid: string, type: string, payload: unknown) => {
    h.trace.push(`log:${type}:${JSON.stringify(payload)}`);
  },
}));
vi.mock("../scope-ceiling.js", async (original) => ({
  ...(await original<typeof import("../scope-ceiling.js")>()),
  forcedFinalize: (opts: unknown) => h.forcedFinalize(opts),
}));
vi.mock("../tool-engine-council.js", async (original) => {
  const real = await original<typeof import("../tool-engine-council.js")>();
  return {
    ...real,
    runConveneCouncil: async function* (_deps: unknown, _msg: string, opts: Record<string, unknown>) {
      h.trace.push(`council:${JSON.stringify({ externalTopic: opts.externalTopic, reason: opts.reason })}`);
      yield { type: "content", content: "[fixture council]" } as StreamChunk;
      return { synthesis: h.synthesis, spliceValue: `SPLICE:${h.synthesis}` };
    },
    spliceConveneToolResult: ((messages, toolCallId, value) =>
      h.spliceMiss
        ? { messages, replaced: false }
        : real.spliceConveneToolResult(messages, toolCallId, value)) as typeof real.spliceConveneToolResult,
  };
});
vi.mock("../grounding-check.js", () => ({
  findUnverifiedClaims: (text: string) => {
    if (text.includes("GTHROW")) throw new Error("fixture grounding failure");
    return text.includes("GCLAIM") ? [{ text: "GCLAIM 42 files" }] : [];
  },
  buildGroundingFootnote: (claims: unknown[]) => `\n[grounding-footnote ${claims.length}]`,
}));
vi.mock("../verification-claims.js", () => ({
  recordVerifications: () => [],
  outcomesFromMessages: () => [],
  checkVerificationClaims: (text: string) => {
    if (text.includes("HTHROW")) throw new Error("fixture host-check failure");
    return text.includes("VCLAIM") ? [{ text: "tests pass", reason: "no recorded run" }] : [];
  },
  buildVerificationFootnote: (claims: unknown[]) => `\n[verification-footer ${claims.length}]`,
}));
vi.mock("../completion-check.js", () => ({
  findCompletionClaim: (text: string) => (text.includes("CDONE") ? "done" : null),
  latestOpenTodos: () => ["todo-b"],
  checkCompletionClaim: (text: string) =>
    text.includes("CDONE")
      ? {
          claim: "done",
          rootGoal: "goal",
          openItems: ["item-a"],
          openTodos: ["todo-b"],
          deliverables: [],
          implementationVerification: "fail",
        }
      : null,
  buildCompletionFooter: () => "\n[completion-footer]",
}));
vi.mock("../../ee/bridge.js", async (original) => ({
  ...(await original<typeof import("../../ee/bridge.js")>()),
  routeFeedback: (...args: unknown[]) => {
    h.trace.push(`routeFeedback:${JSON.stringify(args.slice(0, 5))}`);
    return Promise.resolve();
  },
}));
vi.mock("../../router/decide.js", async (original) => ({
  ...(await original<typeof import("../../router/decide.js")>()),
  reportRouteOutcome: (hash: string, outcome: string) => h.trace.push(`reportRouteOutcome:${hash}:${outcome}`),
}));
vi.mock("../../pil/store.js", async (original) => ({
  ...(await original<typeof import("../../pil/store.js")>()),
  setLastOutputMode: (mode: string) => h.trace.push(`outputMode:${mode}`),
}));

interface Fixture {
  turn: TurnState;
  attempt: AttemptState;
  stream: StreamCallState;
  cx: FinalizeContext;
  abort: AbortController;
}

type Over = {
  turn?: Partial<TurnState>;
  attempt?: Partial<AttemptState>;
  stream?: Partial<StreamCallState>;
  cx?: Record<string, unknown>;
  deps?: Record<string, unknown>;
  /** What `result.response` resolves to; an Error makes it reject. */
  response?: { messages: unknown[] } | Error;
};

function fixture(over: Over = {}): Fixture {
  const abort = new AbortController();
  const turn = {
    runtime: { model: { fixture: "model" }, modelId: "fixture-served-model" },
    modelInfo: undefined,
    stepRouterPhase: undefined,
    attemptedOverflowRecovery: false,
    patternLoopForceHalt: false,
    textToolReSteerCount: 0,
    conveneRunsThisTurn: 0,
    remainingMainSteps: 10,
    outputLimitContinuations: 0,
    emptyFinalRecoveries: 0,
    emptyFinalSpentSteps: 0,
    _topLevelCapState: null,
    ...over.turn,
  } as unknown as TurnState;
  const attempt = {
    assistantText: "",
    streamOk: false,
    retryEmptyFinal: false,
    suppressedMarkupIntent: "",
    finalAnswerFailed: false,
    closeMcp: async () => {
      h.trace.push("closeMcp");
    },
    stepNumber: 0,
    activeToolCalls: [],
    phase1HadToolCalls: false,
    _pendingStructuredResponse: null,
    _pendingStructuredResponseLen: -1,
    ...over.attempt,
  } as unknown as AttemptState;
  const stream = {
    responseToolCalled: false,
    _responseToolEmitCount: 0,
    _lastFinishReason: "stop",
    _outputLimitAction: "none",
    _hardCapHit: false,
    _noProgressHit: false,
    _dispatchEndTurn: null,
    ...over.stream,
  } as unknown as StreamCallState;
  const deps = {
    session: { id: "fin-session" },
    messages: [] as unknown[],
    conversation: {
      append: (m: unknown, seq: unknown) => h.trace.push(`append(${seq}):${JSON.stringify(m)}`),
    },
    appendCompletedTurn: (_u: unknown, msgs: unknown) => h.trace.push(`persist:${JSON.stringify(msgs)}`),
    discardAbortedTurn: () => h.trace.push("discardAbortedTurn"),
    executionRole: "orchestrator",
    fireHook: async (input: { hook_event_name: string; cwd?: string }) => {
      h.trace.push(`hook:${input.hook_event_name}:${input.cwd}`);
    },
    bash: { getCwd: () => "/fixture-cwd" },
    postTurnCompact: async (_p: unknown, _s: unknown, ctx: number) => {
      h.trace.push(`postTurnCompact:${ctx}`);
    },
    reportTurnToolLoad: (n: number) => h.trace.push(`reportTurnToolLoad:${n}`),
    getCompactedThisTurn: () => false,
    hardMaxToolRounds: 400,
    maxToolRounds: 50,
    explicitStepLimit: undefined,
    modelId: "fixture-default-model",
    ...over.deps,
  };
  const response = over.response ?? { messages: [] };
  const cx = {
    deps,
    signal: abort.signal,
    observer: undefined,
    stall: { dispose: () => h.trace.push("stall.dispose") },
    userModelMessage: { role: "user", content: "fixture question" } as ModelMessage,
    userMessage: "fixture question",
    pilCtx: { taskType: undefined, scopeKind: "repo" },
    result: {
      get response() {
        return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
      },
    },
    turnModelId: "fixture-turn-model",
    _topMessagesForCall: [],
    systemForModel: "fixture system",
    providerOpts: {},
    COUNCIL_MAX_CONVENES_PER_TURN: 1,
    explicitLimitNotice: "[EXPLICIT_LIMIT]",
    _toolsAreEmpty: false,
    MAX_TEXT_TOOL_RESTEER: 2,
    _stepLimits: { softCap: 50, hardCap: 100 },
    outputLimitContinuationCap: 2,
    isChitchat: false,
    taskContext: {
      working: { snapshot: () => ({}) },
      completionFacts: () => null,
      deliverableRefusals: async () => [],
    },
    turnMaxOutputTokensParam: { maxOutputTokens: 1000 },
    _ceilingHit: false,
    _hasResponseTools: false,
    taskHash: null,
    turnStartMs: Date.now(),
    routerStore: { getState: () => ({ eeTier: null, taskHash: null }) },
    _debugOn: false,
    _debugTurnId: "fixture-turn",
    _debugSteps: [],
    _pilEnrichmentDeltaSnapshot: 0,
    provider: {},
    system: "fixture system",
    ...over.cx,
  } as unknown as FinalizeContext;
  return { turn, attempt, stream, cx, abort };
}

async function drain<T>(gen: AsyncGenerator<StreamChunk, T, unknown>) {
  const chunks: string[] = [];
  let r = await gen.next();
  while (!r.done) {
    const c = r.value;
    if (c.type === "content") chunks.push(`content:${JSON.stringify(c.content)}`);
    else if (c.type === "structured_response")
      chunks.push(`structured_response:${JSON.stringify(c.structuredResponse)}`);
    else chunks.push(c.type);
    r = await gen.next();
  }
  return { chunks, outcome: r.value };
}

const toolCallMsg = (id: string, name = "read_file") => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: name, input: {} }],
});
const toolResultMsg = (id: string, name = "read_file") => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: name, output: { type: "text", value: "tool output" } }],
});
const textMsg = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });

/** The trace with timings and stacks masked: they vary run to run. */
const stable = () =>
  h.trace.map((l) =>
    l.replace(/"(elapsedMs|durationMs)":\d+/g, '"$1":"<ms>"').replace(/"stack":\[[^\]]*\]/, '"stack":"<stack>"'),
  );

let restoreRuntime: () => void = () => {};

beforeEach(() => {
  h.trace.length = 0;
  h.forcedFinalize = async () => ({ text: "" });
  h.spliceMiss = false;
  h.synthesis = "FIXTURE_SYNTHESIS";
  __resetCouncilConveneForTests();
  const g = globalThis as Record<string, unknown>;
  const previous = g.__muonroiAgentRuntime;
  g.__muonroiAgentRuntime = {
    emitEvent: (e: { kind?: string; level?: string; text?: string; count?: number }) =>
      h.trace.push(`event:${e.kind}${e.level ? `:${e.level}` : ""}:${e.text ?? e.count}`),
  };
  restoreRuntime = () => {
    g.__muonroiAgentRuntime = previous;
  };
  for (const level of ["warn", "error", "file"] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
      const [a, b, c, d] = args;
      h.trace.push(
        level === "file" ? `logger.file:${a}:${c}:${JSON.stringify(d)}` : `logger.${level}:${b}:${JSON.stringify(c)}`,
      );
    }) as never);
  }
  vi.spyOn(console, "warn").mockImplementation((msg: unknown) => {
    h.trace.push(`console.warn:${msg}`);
  });
});

afterEach(() => {
  restoreRuntime();
  vi.restoreAllMocks();
  __resetCouncilConveneForTests();
});

describe("runPostDrainTransitions characterization", () => {
  it("discards a convene when the step also answered with a response tool, then surfaces the answer", async () => {
    requestCouncilConvene("fixture reason", "cv1");
    const f = fixture({
      stream: { responseToolCalled: true, _responseToolEmitCount: 2 },
      attempt: {
        _pendingStructuredResponse: { taskType: "analyze", data: { response: "ANSWER" } },
        _pendingStructuredResponseLen: 6,
      },
    });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
      pending: hasPendingCouncilConvene(),
      sr: f.attempt._pendingStructuredResponse,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "structured_response:{"taskType":"general","data":{"response":"ANSWER"}}",
        ],
        "outcome": {
          "kind": "next",
        },
        "pending": false,
        "sr": {
          "data": {
            "response": "ANSWER",
          },
          "taskType": "general",
        },
        "trace": [
          "logger.warn:convene: discarded — step also emitted a terminal response tool:undefined",
          "persist:[{"role":"assistant","content":"ANSWER"}]",
          "log:f6_synthesis:{"eventSubtype":"response_tool_deduped","data":{"emitted":2,"keptChars":6}}",
        ],
      }
    `);
  });

  it("logs a convene whose response cannot be read, drops the request and falls through", async () => {
    requestCouncilConvene("fixture reason", "cv1");
    const f = fixture({ response: new Error("fixture response failure") });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), pending: hasPendingCouncilConvene() }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "next",
        },
        "pending": false,
        "trace": [
          "logger.error:convene: failed to read response.messages:{"error":"fixture response failure"}",
          "logger.warn:convene: discarded — the step's response could not be read:{"toolCallId":"cv1"}",
        ],
      }
    `);
  });

  it("runs the council with no synthesis and a splice miss, grafting every response message", async () => {
    requestCouncilConvene("fixture reason", "cv1");
    h.spliceMiss = true;
    h.synthesis = "";
    const f = fixture({
      response: { messages: [toolCallMsg("cv1", "convene_council"), toolResultMsg("cv1", "convene_council")] },
      deps: { messages: [{ role: "user", content: "earlier" }] },
      cx: { pilCtx: { taskType: undefined, scopeKind: "external" } },
    });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), runs: f.turn.conveneRunsThisTurn }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"\\n[Convening the council…]\\n"",
          "content:"[fixture council]"",
        ],
        "outcome": {
          "kind": "restart",
        },
        "runs": 1,
        "trace": [
          "council:{"externalTopic":true,"reason":"fixture reason"}",
          "logger.warn:convene: council returned no synthesis:{"reason":"fixture reason"}",
          "logger.warn:convene: tool_result splice found no matching toolCallId:{"toolCallId":"cv1"}",
          "append(null):{"role":"assistant","content":[{"type":"tool-call","toolCallId":"cv1","toolName":"convene_council","input":{}}]}",
          "append(null):{"role":"tool","content":[{"type":"tool-result","toolCallId":"cv1","toolName":"convene_council","output":{"type":"text","value":"tool output"}}]}",
        ],
      }
    `);
  });

  it("guards a second convene in the same turn with a suggestion (splice miss logged)", async () => {
    requestCouncilConvene(null, "cv2");
    h.spliceMiss = true;
    const f = fixture({
      turn: { conveneRunsThisTurn: 1 },
      response: { messages: [toolCallMsg("cv2", "convene_council"), toolResultMsg("cv2", "convene_council")] },
    });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
      runs: f.turn.conveneRunsThisTurn,
      pending: hasPendingCouncilConvene(),
    }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "restart",
        },
        "pending": false,
        "runs": 1,
        "trace": [
          "logger.warn:convene: loop guard hit — suppressing re-convene:{"conveneRunsThisTurn":1,"cap":1}",
          "logger.warn:convene: loop-guard splice found no matching toolCallId:{"toolCallId":"cv2"}",
          "append(null):{"role":"assistant","content":[{"type":"tool-call","toolCallId":"cv2","toolName":"convene_council","input":{}}]}",
          "append(null):{"role":"tool","content":[{"type":"tool-result","toolCallId":"cv2","toolName":"convene_council","output":{"type":"text","value":"tool output"}}]}",
        ],
      }
    `);
  });

  it("hands SAMR phase-1 tool calls to phase 2, grafting the calls with their results", async () => {
    const f = fixture({
      turn: { stepRouterPhase: "phase1" },
      attempt: { phase1HadToolCalls: true },
      response: { messages: [toolCallMsg("s1"), toolResultMsg("s1")] },
    });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), phase: f.turn.stepRouterPhase }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "restart",
        },
        "phase": "phase2",
        "trace": [
          "append(null):{"role":"assistant","content":[{"type":"tool-call","toolCallId":"s1","toolName":"read_file","input":{}}]}",
          "append(null):{"role":"tool","content":[{"type":"tool-result","toolCallId":"s1","toolName":"read_file","output":{"type":"text","value":"tool output"}}]}",
        ],
      }
    `);
  });

  it("still switches SAMR to phase 2 (logged) when the phase-1 response cannot be read", async () => {
    const f = fixture({
      turn: { stepRouterPhase: "phase1" },
      attempt: { phase1HadToolCalls: true },
      response: new Error("fixture response failure"),
    });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), phase: f.turn.stepRouterPhase }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "restart",
        },
        "phase": "phase2",
        "trace": [
          "logger.warn:SAMR: failed to read the phase-1 response; phase 2 starts without it:{"error":"fixture response failure"}",
        ],
      }
    `);
  });

  it("persists a non-string structured answer as JSON and warns when the persist throws", async () => {
    const f = fixture({
      attempt: { _pendingStructuredResponse: { taskType: "general", data: { findings: ["x"] } } },
      deps: {
        appendCompletedTurn: () => {
          throw new Error("fixture db failure");
        },
      },
    });
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable() }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "structured_response:{"taskType":"general","data":{"findings":["x"]}}",
        ],
        "outcome": {
          "kind": "next",
        },
        "trace": [
          "console.warn:[tool-engine] appendCompletedTurn(structured-response) failed: fixture db failure",
        ],
      }
    `);
  });

  it("on abort surfaces, persists (once) and discards the turn with the structured answer", async () => {
    const f = fixture({ attempt: { _pendingStructuredResponse: { taskType: "general", data: { response: "ANS" } } } });
    f.abort.abort();
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable() }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "structured_response:{"taskType":"general","data":{"response":"ANS"}}",
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "persist:[{"role":"assistant","content":"ANS"}]",
          "discardAbortedTurn",
        ],
      }
    `);
  });

  it("warns when the abort-path persist throws", async () => {
    const f = fixture({
      attempt: { _pendingStructuredResponse: { taskType: "general", data: { response: "ANS" } } },
      deps: {
        session: null,
        appendCompletedTurn: () => {
          throw new Error("fixture db failure");
        },
      },
    });
    f.abort.abort();
    const run = await drain(runPostDrainTransitions(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable() }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "structured_response:{"taskType":"general","data":{"response":"ANS"}}",
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "console.warn:[tool-engine] appendCompletedTurn(structured-response, aborted) failed: fixture db failure",
          "discardAbortedTurn",
        ],
      }
    `);
  });
});

describe("finalizeResponse characterization", () => {
  it("skips F6 when a response tool answered", async () => {
    const f = fixture({
      stream: { responseToolCalled: true },
      response: { messages: [toolCallMsg("r1", "respond_general"), toolResultMsg("r1", "respond_general")] },
    });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), streamOk: f.attempt.streamOk }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "next",
        },
        "streamOk": true,
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"skip_response_tool","lastMsgRole":"tool","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":2,"recoveryScheduled":false}}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"r1","toolName":"respond_general","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"r1","toolName":"respond_general","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]}]",
        ],
      }
    `);
  });

  it("synthesizes when the last assistant message is a blank string", async () => {
    h.forcedFinalize = async () => ({ text: "SYNTH_TEXT" });
    const f = fixture({ response: { messages: [{ role: "assistant", content: "   " }] } });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
      text: f.attempt.assistantText,
      steps: f.turn.remainingMainSteps,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"SYNTH_TEXT"",
        ],
        "outcome": {
          "kind": "next",
        },
        "steps": 9,
        "text": "SYNTH_TEXT",
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"fired_text","lastMsgRole":"assistant","elapsedMs":"<ms>","chars":10,"error":null,"ceilingHit":false,"scrubbedLen":1,"recoveryScheduled":false}}",
          "persist:[{"role":"assistant","content":"SYNTH_TEXT"}]",
        ],
      }
    `);
  });

  it("treats non-string, non-array assistant content as already answered", async () => {
    const f = fixture({ response: { messages: [{ role: "assistant", content: { fixture: true } }] } });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable() }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "next",
        },
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"skip_has_text","lastMsgRole":"assistant","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":1,"recoveryScheduled":false}}",
          "persist:[{"role":"assistant","content":{"fixture":true}}]",
        ],
      }
    `);
  });

  it("prefixes the dispatch status line when text already streamed", async () => {
    const f = fixture({
      attempt: { assistantText: "streamed" },
      stream: { _dispatchEndTurn: { jobs: [{ id: "job-1", kind: "task", label: "fixture job" }], text: "" } } as never,
      response: { messages: [toolCallMsg("d1", "task"), toolResultMsg("d1", "task")] },
    });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), text: f.attempt.assistantText }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"\\n\\nStarted in the background: \`job-1\`. Each result resumes the task when it finishes; you can keep talking meanwhile."",
        ],
        "outcome": {
          "kind": "next",
        },
        "text": "streamed

      Started in the background: \`job-1\`. Each result resumes the task when it finishes; you can keep talking meanwhile.",
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"dispatch_end_turn","lastMsgRole":"tool","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":2,"recoveryScheduled":false,"dispatchedJobs":["job-1"],"hostStatusLine":true}}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"d1","toolName":"task","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"d1","toolName":"task","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]},{"role":"assistant","content":"Started in the background: \`job-1\`. Each result resumes the task when it finishes; you can keep talking meanwhile."}]",
        ],
      }
    `);
  });

  it("schedules one empty-final recovery when synthesis leaked tool markup", async () => {
    h.forcedFinalize = async () => {
      throw new ToolCallMarkupLeakError(
        "<function=read_file><parameter=path>a.txt</parameter></function>",
        "fixture-model",
      );
    };
    const f = fixture({ response: { messages: [toolCallMsg("m1"), toolResultMsg("m1")] } });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
      retry: f.attempt.retryEmptyFinal,
      failed: f.attempt.finalAnswerFailed,
      intent: f.attempt.suppressedMarkupIntent,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "failed": false,
        "intent": " You appear to have intended: read_file(path="a.txt"). Make those exact call(s) via the tool interface now.",
        "outcome": {
          "kind": "next",
        },
        "retry": true,
        "trace": [
          "logger.file:warn:Final synthesis failed:{"error":"Provider returned native tool-call markup as its entire answer on a turn with no tools (model=fixture-model); 64 chars suppressed","sessionId":"fin-session"}",
          "log:f6_synthesis:{"data":{"outcome":"error","lastMsgRole":"tool","elapsedMs":"<ms>","chars":0,"error":"Provider returned native tool-call markup as its entire answer on a turn with no tools (model=fixture-model); 64 chars suppressed","ceilingHit":false,"scrubbedLen":2,"recoveryScheduled":true}}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"m1","toolName":"read_file","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"m1","toolName":"read_file","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]}]",
        ],
      }
    `);
  });

  it("appends the failure notice when synthesis throws a plain error", async () => {
    h.forcedFinalize = async () => {
      throw new Error("fixture synthesis failure");
    };
    const f = fixture({ response: { messages: [toolCallMsg("m1"), toolResultMsg("m1")] } });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
      retry: f.attempt.retryEmptyFinal,
      failed: f.attempt.finalAnswerFailed,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"\\n\\n[Task incomplete: the model did not produce a usable final answer. Completed tool results have been retained. Retry the request or switch model.]"",
        ],
        "failed": true,
        "outcome": {
          "kind": "next",
        },
        "retry": false,
        "trace": [
          "logger.file:warn:Final synthesis failed:{"error":"fixture synthesis failure","sessionId":"fin-session"}",
          "log:final_answer_failure:{"model":"fixture-turn-model","data":{"outcome":"error","markupFailure":false,"recoveries":0,"completedToolCalls":0}}",
          "log:f6_synthesis:{"data":{"outcome":"error","lastMsgRole":"tool","elapsedMs":"<ms>","chars":0,"error":"fixture synthesis failure","ceilingHit":false,"scrubbedLen":2,"recoveryScheduled":false}}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"m1","toolName":"read_file","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"m1","toolName":"read_file","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]},{"role":"assistant","content":"\\n\\n[Task incomplete: the model did not produce a usable final answer. Completed tool results have been retained. Retry the request or switch model.]"}]",
        ],
      }
    `);
  });

  it("shows a grounding footnote and persists it with the answer", async () => {
    const f = fixture({
      attempt: { assistantText: "GCLAIM" },
      response: { messages: [toolCallMsg("g1"), toolResultMsg("g1"), textMsg("GCLAIM")] },
    });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), text: f.attempt.assistantText }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"\\n[grounding-footnote 1]"",
        ],
        "outcome": {
          "kind": "next",
        },
        "text": "GCLAIM
      [grounding-footnote 1]",
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"skip_has_text","lastMsgRole":"assistant","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":3,"recoveryScheduled":false}}",
          "event:grounding-flag:1",
          "event:toast:warn:grounding: 1 unverified claim(s) — GCLAIM 42 files",
          "log:grounding_flag:{"data":{"claims":["GCLAIM 42 files"],"count":1}}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"g1","toolName":"read_file","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"g1","toolName":"read_file","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]},{"role":"assistant","content":[{"type":"text","text":"GCLAIM\\n[grounding-footnote 1]"}]}]",
        ],
      }
    `);
  });

  it("appends verification and completion footers to the shown and persisted answer", async () => {
    const f = fixture({
      attempt: { assistantText: "VCLAIM CDONE" },
      response: { messages: [toolCallMsg("v1"), toolResultMsg("v1"), textMsg("VCLAIM CDONE")] },
    });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), text: f.attempt.assistantText }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"\\n[verification-footer 1]"",
          "content:"\\n[completion-footer]"",
        ],
        "outcome": {
          "kind": "next",
        },
        "text": "VCLAIM CDONE
      [verification-footer 1]
      [completion-footer]",
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"skip_has_text","lastMsgRole":"assistant","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":3,"recoveryScheduled":false}}",
          "event:grounding-flag:1",
          "event:toast:warn:grounding: 1 test/build claim(s) without a recorded run — "tests pass" (no recorded run)",
          "log:verification_claim_flag:{"data":{"claims":[{"text":"tests pass","reason":"no recorded run"}],"recordedRuns":0}}",
          "event:toast:warn:completion: answer says done but 2 item(s) remain open and FLOW verification is fail",
          "log:completion_check:{"data":{"status":"incomplete","claim":"done","rootGoal":"goal","openItems":["item-a"],"openTodos":["todo-b"],"implementationVerification":"fail"}}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"v1","toolName":"read_file","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"v1","toolName":"read_file","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]},{"role":"assistant","content":[{"type":"text","text":"VCLAIM CDONE\\n[verification-footer 1]\\n[completion-footer]"}]}]",
        ],
      }
    `);
  });

  it("delivers the answer unchecked when the host checks throw", async () => {
    const f = fixture({
      attempt: { assistantText: "HTHROW" },
      response: { messages: [toolCallMsg("x1"), toolResultMsg("x1"), textMsg("HTHROW")] },
    });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
    }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "next",
        },
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"skip_has_text","lastMsgRole":"assistant","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":3,"recoveryScheduled":false}}",
          "logger.warn:Final-answer host checks failed; answer delivered unchecked:{"error":"fixture host-check failure","stack":"<stack>"}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"x1","toolName":"read_file","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"x1","toolName":"read_file","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]},{"role":"assistant","content":[{"type":"text","text":"HTHROW"}]}]",
        ],
      }
    `);
  });

  it("logs and skips a throwing grounding check", async () => {
    const f = fixture({
      attempt: { assistantText: "GTHROW" },
      response: { messages: [toolCallMsg("y1"), toolResultMsg("y1"), textMsg("GTHROW")] },
    });
    const run = await drain(finalizeResponse(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable() }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "next",
        },
        "trace": [
          "log:f6_synthesis:{"data":{"outcome":"skip_has_text","lastMsgRole":"assistant","elapsedMs":"<ms>","chars":0,"error":null,"ceilingHit":false,"scrubbedLen":3,"recoveryScheduled":false}}",
          "logger.warn:Grounding check failed; answer delivered without the footnote:{"error":"fixture grounding failure"}",
          "persist:[{"role":"assistant","content":[{"type":"tool-call","toolCallId":"y1","toolName":"read_file","input":{}}]},{"role":"tool","content":[{"type":"tool-result","toolCallId":"y1","toolName":"read_file","output":{"type":"text","value":"tool output"},"_sizeCapped":true}]},{"role":"assistant","content":[{"type":"text","text":"GTHROW"}]}]",
        ],
      }
    `);
  });
});

describe("runAttemptEpilogue characterization", () => {
  it("ends an aborted attempt", async () => {
    const f = fixture();
    f.abort.abort();
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable() }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "discardAbortedTurn",
        ],
      }
    `);
  });

  it("re-enters after a pattern-loop halt", async () => {
    const f = fixture({ turn: { patternLoopForceHalt: true } });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable(), halt: f.turn.patternLoopForceHalt }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "halt": false,
        "outcome": {
          "kind": "restart",
        },
        "trace": [
          "event:toast:info:vòng lặp tool được phát hiện — đang tự động tiêm prompt nhắc nhở để agent tự sửa đổi",
          "stall.dispose",
          "closeMcp",
        ],
      }
    `);
  });

  it("re-enters for an empty-final recovery with the suppressed intent", async () => {
    const f = fixture({
      attempt: { retryEmptyFinal: true, streamOk: true, stepNumber: 3, suppressedMarkupIntent: " INTENT" },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
      recoveries: f.turn.emptyFinalRecoveries,
      resteers: f.turn.textToolReSteerCount,
      spent: f.turn.emptyFinalSpentSteps,
      intent: f.attempt.suppressedMarkupIntent,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "intent": "",
        "outcome": {
          "kind": "restart",
        },
        "recoveries": 1,
        "resteers": 1,
        "spent": 4,
        "trace": [
          "append(null):{"role":"user","content":"[Final answer recovery] Your last attempt ended without a usable answer and its text-only synthesis emitted invalid tool markup. Continue the original request from the completed tool evidence above. Do not repeat completed actions. If further work is required, use the actual tool interface subject to its normal approvals; never write tool-call XML as text. Otherwise give the user the verified result and remaining blockers. INTENT"}",
          "log:final_answer_recovery:{"model":"fixture-turn-model","data":{"attempt":1,"spentSteps":4}}",
          "stall.dispose",
          "closeMcp",
        ],
      }
    `);
  });

  it("persists streamed text finalize did not, then reports and ends", async () => {
    const f = fixture({
      attempt: { assistantText: "partial answer", finalAnswerFailed: true },
      turn: { modelInfo: { contextWindow: 8000 }, _topLevelCapState: { cumulative: 7 } } as never,
      cx: {
        taskHash: "fixture-task-hash",
        routerStore: { getState: () => ({ eeTier: "balanced", taskHash: "fixture-store-hash" }) },
      },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable(),
    }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "persist:[{"role":"assistant","content":"partial answer"}]",
          "outputMode:conversational",
          "routeFeedback:["fixture-task-hash","balanced","fixture-served-model","fail",0]",
          "reportRouteOutcome:fixture-store-hash:fail",
          "log:agent_response:{"model":"fixture-turn-model","inputTokens":0,"outputTokens":0,"durationMs":"<ms>","data":{"textLength":14,"toolCallCount":0,"compacted":false,"dsmlLeak":false,"bashCodeBlock":false,"textToolXmlLeak":false,"textToolXmlTool":null,"incomplete":true}}",
          "hook:Stop:/fixture-cwd",
          "postTurnCompact:8000",
          "reportTurnToolLoad:7",
        ],
      }
    `);
  });

  it("falls back to a JSON structured_response when response tools went unused", async () => {
    const f = fixture({
      attempt: { assistantText: 'Here: {"findings":["a"]}', streamOk: true },
      cx: { _hasResponseTools: true, pilCtx: { taskType: "analyze", scopeKind: "repo" } },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable().filter((l) => !l.startsWith("log:agent_response")),
      called: f.stream.responseToolCalled,
    }).toMatchInlineSnapshot(`
      {
        "called": true,
        "chunks": [
          "structured_response:{"taskType":"analyze","data":{"findings":["a"]}}",
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "outputMode:structured",
          "hook:Stop:/fixture-cwd",
          "reportTurnToolLoad:0",
        ],
      }
    `);
  });

  it("keeps text-fallback when the JSON in the answer does not parse", async () => {
    const f = fixture({
      attempt: { assistantText: "Here: {not json}", streamOk: true },
      cx: { _hasResponseTools: true, pilCtx: { taskType: "analyze", scopeKind: "repo" } },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable().filter((l) => !l.startsWith("log:agent_response")) }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "outputMode:text-fallback",
          "hook:Stop:/fixture-cwd",
          "reportTurnToolLoad:0",
        ],
      }
    `);
  });

  it("surfaces the no-progress, hard-cap and step-cap stop notices", async () => {
    const f = fixture({
      attempt: { streamOk: true, stepNumber: 49 },
      stream: { _noProgressHit: true, _hardCapHit: true, _lastFinishReason: "tool-calls" },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({ ...run, trace: stable().filter((l) => !l.startsWith("log:agent_response")) }).toMatchInlineSnapshot(`
      {
        "chunks": [
          "content:"\\n\\n[Stopped: the last steps only repeated tool calls that had already run with identical results — no progress. This turn has no step limit; it ends when it stops moving.]\\n"",
          "content:"\\n\\n[Hard limit reached: Agent hit the absolute step ceiling of 400 steps. This turn cannot continue — too many LLM round-trips. Start a new turn or break your task into smaller steps.]\\n"",
          "content:"\\n\\n[Stopped: Agent paused execution to prevent runaway loops (hit step cap of 50). If you want to continue the current task, simply reply with \\"continue\\" or \\"tiếp tục\\". For long tasks, we strongly recommend running the \`/compact\` command first to free up context memory before continuing.]\\n"",
          "done",
        ],
        "outcome": {
          "kind": "end",
        },
        "trace": [
          "outputMode:conversational",
          "hook:Stop:/fixture-cwd",
          "reportTurnToolLoad:0",
        ],
      }
    `);
  });

  it("continues after an output-limit cut", async () => {
    const f = fixture({
      attempt: { assistantText: "cut repl", streamOk: true },
      stream: { _outputLimitAction: "continue", _lastFinishReason: "length" },
      // Route feedback runs before the re-entry check, so every re-entering attempt reports.
      cx: { taskHash: "fixture-task-hash" },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable().filter((l) => !l.startsWith("log:agent_response")),
      continuations: f.turn.outputLimitContinuations,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "continuations": 1,
        "outcome": {
          "kind": "restart",
        },
        "trace": [
          "outputMode:conversational",
          "routeFeedback:["fixture-task-hash","fast","fixture-served-model","success",0]",
          "append(null):{"role":"user","content":"[Output limit] Your previous reply was cut off because it reached the output-token limit. Your reply ended with:\\n<<<\\ncut repl\\n>>>\\nResume immediately after that point — mid-word or mid-sentence if that is where it stopped. Output ONLY the remaining part: do not repeat text already written, do not restart, apologize, or summarize. If you were in the middle of a tool call, issue it again through the tool interface."}",
          "log:output_limit:{"model":"fixture-turn-model","data":{"action":"continue","attempt":1,"cap":2,"maxOutputTokens":1000}}",
          "event:toast:info:reply hit the output-token limit — continuing (1/2)",
          "closeMcp",
        ],
      }
    `);
  });

  it("re-issues parseable leaked calls as DSML intent when the turn was not persisted", async () => {
    const f = fixture({
      attempt: { assistantText: "<function=read_file><parameter=path>a.txt</parameter></function>" },
    });
    const run = await drain(runAttemptEpilogue(f.turn, f.attempt, f.stream, f.cx));
    expect({
      ...run,
      trace: stable().filter((l) => !l.startsWith("log:agent_response")),
      resteers: f.turn.textToolReSteerCount,
    }).toMatchInlineSnapshot(`
      {
        "chunks": [],
        "outcome": {
          "kind": "restart",
        },
        "resteers": 1,
        "trace": [
          "persist:[{"role":"assistant","content":"<function=read_file><parameter=path>a.txt</parameter></function>"}]",
          "outputMode:conversational",
          "append(null):{"role":"user","content":"[DSML intent: read_file(path=\\"a.txt\\") — re-issue via the tool interface now.]"}",
          "closeMcp",
        ],
      }
    `);
  });
});
