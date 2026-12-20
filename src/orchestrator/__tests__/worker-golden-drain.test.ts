/**
 * Golden records for StreamRunner.runStream's stream DRAIN and its EXITS
 * (stream-runner.ts): a normal tool+text run, cancellation, the failing-tool
 * loop guard, the permission-refusal stop, budget refusals, a mid-stream error
 * part, provider stalls with and without completed tool work, and the debug-env
 * flows (MUONROI_DEBUG_SUBAGENT, wire debug). See worker-transcript.ts.
 */
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { wireDebug } from "../../providers/wire-debug.js";
import * as settings from "../../utils/settings.js";
import { wrapToolSetWithCap, wrapWorkerToolBudget } from "../sub-agent-cap.js";
import { errorPartRound, runWorkerGolden, stallRound, textRound, toolRound } from "./worker-transcript.js";

const readTool = tool({
  description: "read a file",
  inputSchema: z.object({ file_path: z.string() }),
  execute: async ({ file_path }: { file_path: string }) => `contents of ${file_path}`,
});

const failingRead = (message: string) =>
  tool({
    description: "read a file",
    inputSchema: z.object({ file_path: z.string() }),
    execute: async (): Promise<string> => {
      throw new Error(message);
    },
  });

/** Fast provider watchdog: a `stall` round trips it after 300 ms instead of 120 s. */
function fastStallWatchdog(): () => void {
  const stallSpy = vi.spyOn(settings, "getProviderStallTimeoutMs").mockReturnValue(300);
  const progressSpy = vi.spyOn(settings, "getProviderProgressTimeoutMs").mockReturnValue(60_000);
  return () => {
    stallSpy.mockRestore();
    progressSpy.mockRestore();
  };
}

describe("StreamRunner.runStream golden — drain and exits", () => {
  it("drains a tool round then a text answer", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("final report")],
      tools: { read_file: readTool },
      sessionId: "golden-session",
      progress: true,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
        ],
        "callIds": [
          "<uuid>",
          "",
        ],
        "events": [
          "llm-token[0..0]:"final report"",
          "llm-done:chars=12:finish=stop",
        ],
        "interactions": [
          "prompt_breakdown/prepared",
          "subagent_step/general#0",
          "tool_call/read_file#0",
          "tool_result/read_file#0",
          "prompt_breakdown/prepared",
          "subagent_step/general#1",
        ],
        "logs": [
          "info:orchestrator:Worker terminal reply boundary",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": {
          "assistantText": "final report",
          "cancelled": false,
          "lastActivity": "Read file",
          "output": "final report",
          "progress": {
            "text": "final report",
            "toolCalls": 1,
          },
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 40,
            "inputTokens": 200,
            "modelId": "mock-model",
            "outputTokens": 20,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  });

  it("returns [Cancelled] when the caller aborts mid-run", async () => {
    const controller = new AbortController();
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("never seen")],
      tools: { read_file: readTool },
      signal: controller.signal,
      onActivity: () => controller.abort(),
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
        ],
        "callIds": [
          "<uuid>",
        ],
        "events": [],
        "interactions": [],
        "logs": [],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": {
          "assistantText": "",
          "cancelled": true,
          "lastActivity": "Read file",
          "output": "[Cancelled]",
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 20,
            "inputTokens": 100,
            "modelId": "mock-model",
            "outputTokens": 10,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  });

  it("stops on the failing-tool loop guard", async () => {
    const run = await runWorkerGolden({
      rounds: [0, 1, 2, 3, 4].map((i) => toolRound(`c${i}`, "read_file", { file_path: `f${i}.ts` })),
      tools: { read_file: failingRead("ENOENT: no such file") },
      env: { MUONROI_TOOL_FAILURE_LOOP_N: "3" },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
          "Read file",
          "Read file",
          "tool-failure-loop: read_file failed 3x identically",
        ],
        "callIds": [
          "<uuid>",
        ],
        "events": [],
        "interactions": [],
        "logs": [
          "error:orchestrator:[stream-runner] sub-agent terminated: failing-tool-loop guard fired",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c0",
              "tool:tool-result:read_file:c0:"ENOENT: no such file [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('f0.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c0",
              "tool:tool-result:read_file:c0:"ENOENT: no such file [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('f0.ts')"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"ENOENT: no such file [step 2 mirror] This turn: 2 tool call(s) across 2 step(s). read_file×2 ('f0.ts', 'f1.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": {
          "assistantText": "",
          "cancelled": false,
          "failureLoop": "[tool-failure-loop abort] The sub-agent turn was terminated: "read_file" returned the same class of failure 3 times in a row with no successful tool result in between, so no forward progress was being made (emitting tool calls is not progress).
      Last failure: ENOENT: no such file",
          "lastActivity": "Read file",
          "output": "[tool-failure-loop abort] The sub-agent turn was terminated: "read_file" returned the same class of failure 3 times in a row with no successful tool result in between, so no forward progress was being made (emitting tool calls is not progress).
      Last failure: ENOENT: no such file",
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 60,
            "inputTokens": 300,
            "modelId": "mock-model",
            "outputTokens": 30,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  });

  it("stops on a permission refusal before the loop detector sees it", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("never seen")],
      tools: { read_file: failingRead("permission_required: read_file a.ts (denied)") },
      env: { MUONROI_TOOL_FAILURE_LOOP_N: "2" },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
        ],
        "callIds": [
          "<uuid>",
        ],
        "events": [],
        "interactions": [],
        "logs": [
          "warn:orchestrator:Worker permission failure is terminal for this attempt",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": {
          "assistantText": "",
          "cancelled": false,
          "failureLoop": "Worker stopped after permission refusal: permission_required: read_file a.ts (denied). No automatic tool retry. The user can select /permissions auto|yolo or relaunch after repairing the approval channel; expired/denied requests are not renewed.",
          "lastActivity": "Read file",
          "output": "Worker stopped after permission refusal: permission_required: read_file a.ts (denied). No automatic tool retry. The user can select /permissions auto|yolo or relaunch after repairing the approval channel; expired/denied requests are not renewed.",
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 20,
            "inputTokens": 100,
            "modelId": "mock-model",
            "outputTokens": 10,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  });

  it("skips budget refusals in the loop detector and returns budget_exhausted", async () => {
    const state = wrapToolSetWithCap({}, { maxHardRefusals: 2 }).state;
    state.cumulative = state.hardMax ?? state.max;
    const run = await runWorkerGolden({
      rounds: [0, 1, 2, 3].map((i) => toolRound(`c${i}`, "read_file", { file_path: `f${i}.ts` })),
      tools: wrapWorkerToolBudget({ read_file: readTool }, state),
      prepared: { subAgentCapState: state },
      env: { MUONROI_TOOL_FAILURE_LOOP_N: "2" },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
          "Read file",
        ],
        "callIds": [
          "<uuid>",
          "",
        ],
        "events": [
          "llm-done:chars=0:finish=tool-calls",
        ],
        "interactions": [],
        "logs": [
          "warn:orchestrator:budget_exhausted: Worker stopped after repeated tool-output budget refusals.",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c0",
              "tool:tool-result:read_file:c0:"[sub-agent tool budget exhausted (240000/120000 chars). Furt…turn: 1 tool call(s) across 1 step(s). read_file×1 ('f0.ts')(215)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": {
          "assistantText": "",
          "budgetExhausted": true,
          "cancelled": false,
          "lastActivity": "Read file",
          "output": "budget_exhausted: Worker stopped after repeated tool-output budget refusals.",
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 40,
            "inputTokens": 200,
            "modelId": "mock-model",
            "outputTokens": 20,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  });

  it("throws a mid-stream error part", async () => {
    const run = await runWorkerGolden({ rounds: [errorPartRound("upstream exploded")] });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [],
        "callIds": [
          "<uuid>",
        ],
        "events": [],
        "interactions": [],
        "logs": [
          "warn:orchestrator:Worker stream request failed",
          "warn:orchestrator:Worker provider stream ended without a usage report",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 0,
          },
        ],
        "result": "throw:Error:upstream exploded",
        "usage": {
          "billed": undefined,
          "recorded": [],
        },
      }
    `);
  });

  it("returns the stall failure when the provider stalls before any tool work", async () => {
    const run = await runWorkerGolden({ rounds: [stallRound(60_000)], before: fastStallWatchdog });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider.",
        ],
        "callIds": [
          "<uuid>",
        ],
        "events": [
          "toast:error:Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider.",
        ],
        "interactions": [],
        "logs": [
          "warn:orchestrator:Worker provider stall",
          "warn:orchestrator:Worker provider stream ended without a usage report",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 0,
          },
        ],
        "result": {
          "assistantText": "",
          "cancelled": false,
          "lastActivity": "starting",
          "output": "Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider.",
          "stalled": true,
        },
        "usage": {
          "billed": undefined,
          "recorded": [],
        },
      }
    `);
  }, 30_000);

  it("asks for a stall report after completed tool work", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), stallRound(60_000), textRound("did a.ts")],
      tools: { read_file: readTool },
      before: fastStallWatchdog,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
        ],
        "callIds": [
          "<uuid>",
          "",
        ],
        "events": [
          "llm-done:chars=0:finish=tool-calls",
        ],
        "interactions": [],
        "logs": [
          "warn:orchestrator:Worker provider stall",
          "info:orchestrator:Worker terminal reply boundary",
          "warn:orchestrator:Worker provider stream ended without a usage report",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
              "user:text:"The model provider stopped responding mid-task (Model not responding — no output…ete results, and exactly what remains undone. Do not claim the task is complete.(499)"",
            ],
            "maxOutputTokens": 4096,
            "tools": 0,
          },
        ],
        "result": {
          "assistantText": "did a.ts",
          "cancelled": false,
          "incomplete": "worker_incomplete: provider stalled after 1 tool calls; the worker's own report of completed work follows (unverified, task not finished)",
          "lastActivity": "Read file",
          "output": "worker_incomplete: provider stalled after 1 tool calls; the worker's own report of completed work follows (unverified, task not finished)
      did a.ts",
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 40,
            "inputTokens": 200,
            "modelId": "mock-model",
            "outputTokens": 20,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  }, 30_000);

  it("falls back to the stall failure when the stall report also fails", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), stallRound(60_000), stallRound(60_000)],
      tools: { read_file: readTool },
      before: fastStallWatchdog,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
          "Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider.",
        ],
        "callIds": [
          "<uuid>",
          "",
        ],
        "events": [
          "llm-done:chars=0:finish=tool-calls",
          "toast:error:Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider.",
        ],
        "interactions": [],
        "logs": [
          "warn:orchestrator:Worker provider stall",
          "info:orchestrator:Worker terminal reply boundary",
          "error:orchestrator:[stream-runner] final synthesis failed",
          "warn:orchestrator:Worker provider stream ended without a usage report",
          "warn:orchestrator:Worker provider stream ended without a usage report",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
              "user:text:"The model provider stopped responding mid-task (Model not responding — no output…ete results, and exactly what remains undone. Do not claim the task is complete.(499)"",
            ],
            "maxOutputTokens": 4096,
            "tools": 0,
          },
        ],
        "result": {
          "assistantText": "",
          "cancelled": false,
          "lastActivity": "Read file",
          "output": "Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider.",
          "stalled": true,
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 20,
            "inputTokens": 100,
            "modelId": "mock-model",
            "outputTokens": 10,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  }, 30_000);

  it("writes the sub-agent debug trail when MUONROI_DEBUG_SUBAGENT=1", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("final report")],
      tools: { read_file: readTool },
      env: { MUONROI_DEBUG_SUBAGENT: "1" },
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
        ],
        "callIds": [
          "<uuid>",
          "",
        ],
        "events": [
          "llm-token[0..0]:"final report"",
          "llm-done:chars=12:finish=stop",
        ],
        "interactions": [],
        "logs": [
          "diag:debug:orchestrator.subagent:Sub-agent started",
          "diag:debug:orchestrator.subagent:Sub-agent stream finished",
          "diag:debug:orchestrator.subagent:Sub-agent stream ended",
          "info:orchestrator:Worker terminal reply boundary",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": {
          "assistantText": "final report",
          "cancelled": false,
          "lastActivity": "Read file",
          "output": "final report",
        },
        "usage": {
          "billed": {
            "cachedInputTokens": 40,
            "inputTokens": 200,
            "modelId": "mock-model",
            "outputTokens": 20,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
      }
    `);
  });

  it("logs the request and every chunk to the wire debug sink", async () => {
    const wire: string[] = [];
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), errorPartRound("wire boom")],
      tools: { read_file: readTool },
      before: () => {
        const prev = wireDebug.enabled;
        (wireDebug as { enabled: boolean }).enabled = true;
        const spies = [
          vi.spyOn(wireDebug, "logRequest").mockImplementation((m) => {
            wire.push(`request:${m.providerId}:${m.modelId}:tools=${m.toolNames?.join(",")}`);
          }),
          vi.spyOn(wireDebug, "logChunk").mockImplementation((p, t, extra) => {
            wire.push(`chunk:${p}:${t}:${JSON.stringify(extra)}`);
          }),
          vi.spyOn(wireDebug, "logError").mockImplementation((p, e) => {
            wire.push(`error:${p}:${(e as Error).message}`);
          }),
        ];
        return () => {
          (wireDebug as { enabled: boolean }).enabled = prev;
          for (const s of spies) s.mockRestore();
        };
      },
    });
    expect({ ...run, wire }).toMatchInlineSnapshot(`
      {
        "activity": [
          "Read file",
        ],
        "callIds": [
          "<uuid>",
        ],
        "events": [],
        "interactions": [],
        "logs": [
          "warn:orchestrator:Worker stream request failed",
          "warn:orchestrator:Worker provider stream ended without a usage report",
        ],
        "prompts": [
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
          {
            "lines": [
              "system:"you are a sub-agent"",
              "user:text:"go --- [Session context — working directory, task guidance, and available tools]… discover slugs, action=scope to inspect, action=reset to return to shell scope.(646)"",
              "assistant:tool-call:read_file:c1",
              "tool:tool-result:read_file:c1:"contents of a.ts [step 1 mirror] This turn: 1 tool call(s) across 1 step(s). read_file×1 ('a.ts')"",
            ],
            "maxOutputTokens": 4096,
            "temperature": 0.5,
            "tools": 1,
          },
        ],
        "result": "throw:Error:wire boom",
        "usage": {
          "billed": {
            "cachedInputTokens": 20,
            "inputTokens": 100,
            "modelId": "mock-model",
            "outputTokens": 10,
          },
          "recorded": [
            {
              "cacheCreationTokens": 0,
              "cacheReadTokens": 20,
              "inputTokens": 100,
              "modelId": "mock-model",
              "outputTokens": 10,
              "source": "task",
            },
          ],
        },
        "wire": [
          "request:deepseek:mock-model:tools=read_file",
          "chunk:deepseek:start:{}",
          "chunk:deepseek:start-step:{}",
          "chunk:deepseek:tool-call:{}",
          "chunk:deepseek:tool-result:{}",
          "chunk:deepseek:finish-step:{}",
          "chunk:deepseek:start-step:{}",
          "error:deepseek:wire boom",
          "chunk:deepseek:error:{"errorMsg":"wire boom"}",
        ],
      }
    `);
  });
});
