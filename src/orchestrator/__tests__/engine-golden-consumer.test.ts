/**
 * Golden transcripts for executeToolEngine's stream CONSUMER and POST-DRAIN
 * paths (tool-engine.ts): response-tool spam cap, bash safety-block intercept,
 * tool-error repetition abort, convene_council run + loop guard, SAMR phase
 * switch, text-tool re-steer exhaustion, debug pipeline trace and the explicit
 * --max-tool-rounds limit. See engine-transcript.ts for the record shape.
 */
import { describe, expect, it, vi } from "vitest";
import { type StreamChunks, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { setDebugEnabled } from "../../state/turn-trace.js";
import * as settings from "../../utils/settings.js";
import { requestCouncilConvene } from "../council-request.js";
import * as councilModule from "../tool-engine-council.js";
import { pickCatalogModel } from "./conversation-alignment-harness.js";
import { runGolden, stallRound } from "./engine-transcript.js";

const flags = vi.hoisted(() => ({
  responseTools: false,
  bashResult: null as null | { success: boolean; output?: string; error?: string },
}));

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));
vi.mock("../../providers/vision-proxy.js", async (original) => ({
  ...(await original<typeof import("../../providers/vision-proxy.js")>()),
  planImageHandlingForTextOnlyModel: async () => ({ strategy: "unavailable", notice: "VISION_UNAVAILABLE_FIXTURE" }),
  proxyVision: async () => {
    throw new Error("[engine-golden-consumer] proxyVision must not run in tests: it calls real providers");
  },
}));
// Characterization shims for engine code an Agent turn cannot reach today; each is
// inert unless its flag is set, so the other goldens run the real pipeline.
// (1) respond_* tools: the stubbed PIL yields none, and filterExecutionTools drops any
//     non-native tool (orchestration-policy.ts, since b014c9b9), so the response-tool
//     buffering and spam cap only run when both are re-admitted here.
vi.mock("../../pil/layer6-output.js", async (original) => {
  const real = await original<typeof import("../../pil/layer6-output.js")>();
  const { buildResponseTools } = await import("../../pil/response-tools.js");
  return {
    ...real,
    getResponseToolSet: (...args: Parameters<typeof real.getResponseToolSet>) =>
      flags.responseTools ? buildResponseTools("general") : real.getResponseToolSet(...args),
  };
});
vi.mock("../orchestration-policy.js", async (original) => {
  const real = await original<typeof import("../orchestration-policy.js")>();
  return {
    ...real,
    filterExecutionTools: ((merged, native, role, allowed) => {
      const kept = real.filterExecutionTools(merged, native, role, allowed);
      if (!flags.responseTools) return kept;
      const respond = Object.entries(merged).filter(([name]) => name.startsWith("respond_"));
      return { ...kept, ...Object.fromEntries(respond) };
    }) as typeof real.filterExecutionTools,
  };
});
// (2) bash safety block: registry bash returns its block as the STRING
//     "ERROR: BLOCKED (...)" (builtin-output.ts toolResultText), which parseSafetyBlock's
//     ^BLOCKED anchor never matches, so the engine's intercept only runs for a
//     structured `{ success: false, error: "BLOCKED (...)" }` result, supplied here.
vi.mock("../../tools/registry.js", async (original) => {
  const real = await original<typeof import("../../tools/registry.js")>();
  return {
    ...real,
    createBuiltinTools: ((...args: Parameters<typeof real.createBuiltinTools>) => {
      const tools = real.createBuiltinTools(...args);
      if (flags.bashResult && tools.bash) {
        const result = flags.bashResult;
        tools.bash = { ...tools.bash, execute: async () => result } as typeof tools.bash;
      }
      return tools;
    }) as typeof real.createBuiltinTools,
  };
});

const read = (id: string) =>
  toolCallStream({ toolCallId: id, toolName: "read_file", input: { file_path: "fixture.txt" } });
const bash = (id: string, command: string) => toolCallStream({ toolCallId: id, toolName: "bash", input: { command } });

/** One step carrying several tool calls. */
function multiCall(calls: Array<{ id: string; name: string; input: Record<string, unknown> }>): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    ...calls.map((c) => ({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) })),
    {
      type: "finish",
      finishReason: { unified: "tool-calls" as const, raw: undefined },
      usage: {
        inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
    },
  ] as StreamChunks;
}

describe("executeToolEngine golden — consumer and post-drain paths", () => {
  it("finalizes with the buffered answer once a response tool is spammed past the cap", async () => {
    flags.responseTools = true;
    try {
      const run = await runGolden({
        streams: [
          multiCall([
            { id: "g1", name: "respond_general", input: { response: "short" } },
            { id: "g2", name: "respond_general", input: { response: "the longest buffered answer wins" } },
            { id: "g3", name: "respond_general", input: { response: "mid answer" } },
          ]),
          textOnlyStream("NEVER_SERVED"),
        ],
        // The orchestrator role's tool set has no respond_* or bash tools.
        agentOptions: { executionRole: "worker" },
      });
      expect(run).toMatchInlineSnapshot(`
        {
          "agentCalls": 1,
          "events": [],
          "interactions": [
            "f6_synthesis/response_tool_spam_abort",
          ],
          "transcript": [
            "tool_calls:respond_general",
            "structured_response:general",
            "done",
          ],
        }
      `);
    } finally {
      flags.responseTools = false;
    }
  }, 60_000);

  it("reports a real registry bash block as a failed result (safety fix d0667b66)", async () => {
    const run = await runGolden({
      streams: [bash("b0", "mkfs /dev/null-fixture"), textOnlyStream("REAL_BLOCK_DONE")],
      agentOptions: { executionRole: "worker" },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 2,
        "events": [],
        "interactions": [
          "tool_call/bash",
          "tool_result/bash",
          "f6_synthesis",
        ],
        "transcript": [
          "tool_calls:bash",
          "tool_result:bash:fail",
          "content:"REAL_BLOCK_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  for (const [kind, label] of [
    ["git-safety", "auto-approves a lower-severity block in yolo mode"],
    ["catastrophic", "keeps a catastrophic block blocked when no override handler answers"],
    ["empty-bash", "auto-blocks an empty-bash block without asking"],
  ] as const) {
    it(label, async () => {
      flags.bashResult = { success: false, error: `BLOCKED (${kind}): fixture ${kind} reason` };
      try {
        const run = await runGolden({
          streams: [bash(`b-${kind}`, "echo fixture"), textOnlyStream(`SAFETY_${kind}_DONE`)],
          agentOptions: { executionRole: "worker" },
        });
        expect(run).toMatchSnapshot();
      } finally {
        flags.bashResult = null;
      }
    }, 60_000);
  }

  it("aborts after the same tool error repeats", async () => {
    const run = await runGolden({
      streams: [
        toolCallStream({ toolCallId: "e1", toolName: "no_such_tool_fixture", input: { x: 1 } }),
        toolCallStream({ toolCallId: "e2", toolName: "no_such_tool_fixture", input: { x: 1 } }),
        toolCallStream({ toolCallId: "e3", toolName: "no_such_tool_fixture", input: { x: 1 } }),
        toolCallStream({ toolCallId: "e4", toolName: "no_such_tool_fixture", input: { x: 1 } }),
        textOnlyStream("REPETITION_NOT_ABORTED"),
      ],
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 3,
        "events": [],
        "interactions": [
          "tool_call/no_such_tool_fixture",
          "tool_result/no_such_tool_fixture",
          "tool_call/no_such_tool_fixture",
          "tool_result/no_such_tool_fixture",
          "tool_call/no_such_tool_fixture",
          "tool_result/no_such_tool_fixture",
          "error/tool_repetition_abort",
        ],
        "transcript": [
          "tool_calls:no_such_tool_fixture",
          "tool_result:no_such_tool_fixture:fail",
          "tool_calls:no_such_tool_fixture",
          "tool_result:no_such_tool_fixture:fail",
          "tool_calls:no_such_tool_fixture",
          "tool_result:no_such_tool_fixture:fail",
          "error:"[tool-repetition abort] The \\"no_such_tool_fixture\\" tool failed 3 times in a row with the same input and the same error. Stopping to avoid burning more tokens on a stuck loop.\\nLast error: Model tried to call unavailable tool 'no_such_tool_fixture'. Available tools: context_load, skill_load, skill_create, read_file, grep, compact, read_pil_context, convene_council, ask_user, task, delegate, delegation_send, delegation_read, d\\nRephrase your request, switch tools, or fix the failing arguments before retrying."",
          "done",
        ],
      }
    `);
  }, 60_000);

  // Agent turns register only the background convene_council (builtin-escalation.ts:15), so the
  // in-turn convene consumption is driven here by queueing the request directly while
  // the step that owns the tool-result is in flight (as the in-turn tool would).
  it("runs a convened council once and guards a second convene in the same turn", async () => {
    const synthesisRuns: string[] = [];
    const run = await runGolden({
      streams: [read("cv1"), textOnlyStream("AFTER_FIRST"), read("cv2"), textOnlyStream("AFTER_SECOND")],
      before: (h) => {
        const councilSpy = vi.spyOn(councilModule, "runConveneCouncil").mockImplementation(async function* () {
          synthesisRuns.push("run");
          yield { type: "content", content: "[fixture council]" };
          return { synthesis: "FIXTURE_SYNTHESIS", spliceValue: "FIXTURE_SYNTHESIS" };
        } as unknown as typeof councilModule.runConveneCouncil);
        const original = h.mock.model.doStream.bind(h.mock.model);
        let agentCall = 0;
        const streamSpy = vi.spyOn(h.mock.model, "doStream").mockImplementation(async (options) => {
          if (options.tools?.length) {
            agentCall++;
            if (agentCall === 2) requestCouncilConvene("fixture reason", "cv1");
            if (agentCall === 4) requestCouncilConvene("fixture reason", "cv2");
          }
          return original(options);
        });
        return () => {
          streamSpy.mockRestore();
          councilSpy.mockRestore();
        };
      },
    });
    expect(synthesisRuns).toEqual(["run"]);
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 5,
        "events": [],
        "interactions": [
          "tool_call/read_file",
          "tool_result/read_file",
          "tool_call/read_file",
          "tool_result/read_file",
          "f6_synthesis",
        ],
        "transcript": [
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "content:"AFTER_FIRST\\n[Convening the council…]\\n[fixture council]"",
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "content:"AFTER_SECONDAFTER_SECOND"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("switches SAMR phase 1 tool calls to the phase-2 model", async () => {
    const run = await runGolden({
      streams: [read("s1"), textOnlyStream("SAMR_DONE")],
      modelId: await pickCatalogModel((row) => row.tier === "premium"),
      agentOptions: { executionRole: "worker" },
      userSettings: { stepRouter: { enabled: true, toolExecutionTier: "balanced" } },
      extraEnv: { MUONROI_STEP_ROUTER_ACK: "1" },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 2,
        "events": [],
        "interactions": [
          "tool_call/read_file",
          "tool_result/read_file",
          "f6_synthesis",
        ],
        "transcript": [
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "content:"SAMR_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("warns after the text-tool re-steers are exhausted", async () => {
    const leak = () => textOnlyStream("<read_file>\n<path>fixture.txt</path>\n</read_file>");
    const run = await runGolden({ streams: [leak(), leak(), leak(), textOnlyStream("NEVER_SERVED")] });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 3,
        "events": [
          "toast:model wrote a read_file tool call as text — re-steering to use the tool interface",
          "toast:model wrote a read_file tool call as text — re-steering to use the tool interface",
          "toast:model emitted a read_file tool call as text — action not executed",
        ],
        "interactions": [
          "f6_synthesis",
          "text_tool_resteer",
          "f6_synthesis",
          "text_tool_resteer",
          "f6_synthesis",
        ],
        "transcript": [
          "content:"<read_file>\\n<path>fixture.txt</path>\\n</read_file><read_file>\\n<path>fixture.txt</path>\\n</read_file><read_file>\\n<path>fixture.txt</path>\\n</read_file>\\n\\n[⚠ The model wrote a \`read_file\` tool call as TEXT instead of invoking the tool, so that action did NOT run and this turn made no real progress. Re-run the request (optionally with a more capable model) — the tool interface was not used.]\\n"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("appends the debug pipeline trace", async () => {
    const run = await runGolden({
      streams: [textOnlyStream("DEBUG_DONE")],
      before: () => {
        setDebugEnabled(true);
        return () => setDebugEnabled(false);
      },
    });
    // Durations, token counts and spend vary run to run; the trace's shape does not. A fast
    // runner prints "<1ms" where a slow one prints "3ms" (CI run 50501508311), so the "<" goes too.
    const stable = { ...run, transcript: run.transcript.map((line) => line.replace(/<?\d+(\.\d+)?/g, "#")) };
    expect(stable).toMatchInlineSnapshot(`
      {
        "agentCalls": 1,
        "events": [],
        "interactions": [
          "f6_synthesis",
        ],
        "transcript": [
          "content:"DEBUG_DONE\\n┌─ Pipeline Trace ─────────────────────────\\n│ ▸ Background PIL preparation [#ms]\\n│   task=none domain=none layers=[]\\n│ ▸ Router [#ms]\\n│   kept deepseek-v#-flash\\n│ Model: deepseek-v#-flash | ↑# ↓# | $#\\n└──────────────────────────────────────────\\n"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("stops at the explicit --max-tool-rounds limit", async () => {
    const run = await runGolden({
      streams: [read("x1"), read("x2"), read("x3"), textOnlyStream("LIMIT_NOT_HIT")],
      agentOptions: { explicitStepLimit: 2 },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 2,
        "events": [],
        "interactions": [
          "tool_call/read_file",
          "tool_result/read_file",
          "tool_call/read_file",
          "tool_result/read_file",
          "f6_synthesis",
        ],
        "transcript": [
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "content:"\\n\\n[Stopped at --max-tool-rounds 2. Completed tool results are retained.]\\n"",
          "done",
        ],
      }
    `);
  }, 60_000);
  it("stops at the loop top when a re-prompt finds the explicit limit spent", async () => {
    const run = await runGolden({
      streams: [stallRound(60_000), textOnlyStream("LIMIT_NOT_HIT")],
      agentOptions: { explicitStepLimit: 1 },
      before: () => {
        const stallSpy = vi.spyOn(settings, "getProviderStallTimeoutMs").mockReturnValue(300);
        return () => stallSpy.mockRestore();
      },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 1,
        "events": [
          "stream-retry#1:TimeoutError:provider-stall (no first byte) — re-prompting",
          "toast:Model stalled — re-prompting (attempt 1/1)…",
        ],
        "interactions": [
          "error/provider-stall",
          "stream_retry",
        ],
        "transcript": [
          "content:"\\n\\n[Stopped at --max-tool-rounds 1. Completed tool results are retained.]\\n"",
          "done",
        ],
      }
    `);
  }, 60_000);
});
