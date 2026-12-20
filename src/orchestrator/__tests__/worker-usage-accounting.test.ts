/**
 * Worker usage accounting: ONE recorded `task` usage row per provider call that sent a `finish`
 * chunk, and the runner's billed usage equals their sum when runStream returns.
 *
 * Before the usage tap, the worker's only sink was streamText's onFinish: never called for a
 * stream call the drain broke off (failing-tool loop, permission refusal, cancel), called with
 * undefined totals after a stall, and blind to the tool-free follow-up calls (stall report,
 * length continuation, forced synthesis, schema recovery), which billed nothing.
 */
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as settings from "../../utils/settings.js";
import {
  errorPartRound,
  GOLDEN_USAGE,
  runWorkerGolden,
  stallRound,
  textRound,
  toolRound,
  type WorkerGolden,
} from "./worker-transcript.js";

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

function fastStallWatchdog(): () => void {
  const stallSpy = vi.spyOn(settings, "getProviderStallTimeoutMs").mockReturnValue(300);
  const progressSpy = vi.spyOn(settings, "getProviderProgressTimeoutMs").mockReturnValue(60_000);
  return () => {
    stallSpy.mockRestore();
    progressSpy.mockRestore();
  };
}

/** One GOLDEN_USAGE call as recordUsage receives it. */
const ROW = {
  source: "task",
  modelId: "mock-model",
  inputTokens: 100,
  outputTokens: 10,
  cacheReadTokens: 20,
  cacheCreationTokens: 0,
};

const rows = (n: number) => Array.from({ length: n }, () => ROW);

const billedFor = (n: number) => ({
  modelId: "mock-model",
  inputTokens: 100 * n,
  outputTokens: 10 * n,
  cachedInputTokens: 20 * n,
});

const NO_USAGE_WARNING = "Worker provider stream ended without a usage report";

function warningsCollector() {
  const warnings: Array<{ msg: string; ctx: Record<string, unknown> }> = [];
  return {
    warnings,
    onLog: (_level: string, _ns: string, msg: string, ctx: unknown) => {
      if (msg === NO_USAGE_WARNING) warnings.push({ msg, ctx: (ctx ?? {}) as Record<string, unknown> });
    },
  };
}

function expectOneRowPerCall(run: WorkerGolden, calls: number): void {
  expect(run.prompts).toHaveLength(calls);
  expect(run.usage.recorded).toEqual(rows(calls));
  expect(run.usage.billed).toEqual(billedFor(calls));
}

describe("worker usage accounting — one row per provider call", () => {
  it("records each call of a normal tool + text run once (no onFinish double count)", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("final report")],
      tools: { read_file: readTool },
    });
    expectOneRowPerCall(run, 2);
  });

  it("records every call of a failing-tool loop, including the broken-off step", async () => {
    const run = await runWorkerGolden({
      rounds: [0, 1, 2, 3, 4].map((i) => toolRound(`c${i}`, "read_file", { file_path: `f${i}.ts` })),
      tools: { read_file: failingRead("ENOENT: no such file") },
      env: { MUONROI_TOOL_FAILURE_LOOP_N: "3" },
    });
    expect((run.result as { failureLoop?: string }).failureLoop).toContain("tool-failure-loop");
    expectOneRowPerCall(run, 3);
  });

  it("records the call a permission refusal broke off", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("never seen")],
      tools: { read_file: failingRead("permission_required: read_file a.ts (denied)") },
      env: { MUONROI_TOOL_FAILURE_LOOP_N: "2" },
    });
    expect((run.result as { failureLoop?: string }).failureLoop).toContain("permission refusal");
    expectOneRowPerCall(run, 1);
  });

  it("records the tool step and the stall-report follow-up after a stall; warns for the stalled call", async () => {
    const log = warningsCollector();
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), stallRound(60_000), textRound("did a.ts")],
      tools: { read_file: readTool },
      before: fastStallWatchdog,
      onLog: log.onLog,
    });
    expect((run.result as { incomplete?: string }).incomplete).toContain("provider stalled");
    expect(run.prompts).toHaveLength(3);
    // The stalled call (2nd) never sent `finish`: no row, no estimate, one warning.
    expect(run.usage.recorded).toEqual(rows(2));
    expect(run.usage.billed).toEqual(billedFor(2));
    expect(log.warnings).toHaveLength(1);
  }, 30_000);

  it("records nothing for a stall before any step and logs one warning with the callId", async () => {
    const log = warningsCollector();
    const run = await runWorkerGolden({ rounds: [stallRound(60_000)], before: fastStallWatchdog, onLog: log.onLog });
    expect((run.result as { stalled?: boolean }).stalled).toBe(true);
    expect(run.usage.recorded).toEqual([]);
    expect(run.usage.billed).toBeUndefined();
    expect(log.warnings).toHaveLength(1);
    expect(String(log.warnings[0]?.ctx.callId)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  }, 30_000);

  it("records nothing for a mid-stream error part and warns once", async () => {
    const log = warningsCollector();
    const run = await runWorkerGolden({ rounds: [errorPartRound("upstream exploded")], onLog: log.onLog });
    expect(run.result).toBe("throw:Error:upstream exploded");
    expect(run.usage.recorded).toEqual([]);
    expect(log.warnings).toHaveLength(1);
  });

  it("records the length-continuation follow-up call", async () => {
    const run = await runWorkerGolden({
      rounds: [
        toolRound("c1", "read_file", { file_path: "a.ts" }),
        textRound("first half, ", "length"),
        textRound("second half."),
      ],
      tools: { read_file: readTool },
    });
    expect((run.result as { output: string }).output).toContain("second half.");
    expectOneRowPerCall(run, 3);
  });

  it("records the forced-synthesis follow-up call", async () => {
    const run = await runWorkerGolden({
      rounds: [toolRound("c1", "read_file", { file_path: "a.ts" }), textRound("synthesized findings")],
      tools: { read_file: readTool },
      prepared: { maxSteps: 1 },
    });
    expect((run.result as { output: string }).output).toContain("synthesized findings");
    expectOneRowPerCall(run, 2);
  });

  it("records the schema-recovery synthesis call (the rejected prompt never reached the provider)", async () => {
    const first = toolRound("c1", "read_file", { file_path: "a.ts" });
    const call = first.find((p) => p.type === "tool-call") as LanguageModelV3StreamPart & {
      providerMetadata?: unknown;
    };
    call.providerMetadata = { fixture: { invalid: new Date("2026-01-01T00:00:00Z") } };
    const run = await runWorkerGolden({
      rounds: [first, textRound("recovered report")],
      tools: { read_file: readTool },
      prepared: { maxSteps: 1 },
    });
    expect((run.result as { output: string }).output).toContain("recovered report");
    expectOneRowPerCall(run, 2);
  });

  it("has the billed usage of a late `finish` (provider ignoring the abort) complete when runStream returns", async () => {
    // Call 1: failing tool, finish at once. Call 2: failing tool at once, `finish` only 150 ms
    // later and regardless of the abort the failing-tool-loop guard sends — a provider that
    // ignores the abort and bills the step anyway.
    const doStreamCalls: LanguageModelV3CallOptions[] = [];
    const finish: LanguageModelV3StreamPart = {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: GOLDEN_USAGE,
    };
    const model = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-model",
      supportedUrls: {},
      doStreamCalls,
      doGenerate: async () => {
        throw new Error("doGenerate is not used by workers");
      },
      doStream: async (options: LanguageModelV3CallOptions) => {
        const n = doStreamCalls.push(options);
        const late = n >= 2;
        return {
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({
                type: "tool-call",
                toolCallId: `c${n}`,
                toolName: "read_file",
                input: JSON.stringify({ file_path: `f${n}.ts` }),
              });
              if (!late) {
                controller.enqueue(finish);
                controller.close();
                return;
              }
              setTimeout(() => {
                controller.enqueue(finish);
                controller.close();
              }, 150);
            },
          }),
        };
      },
    };
    const run = await runWorkerGolden({
      model,
      tools: { read_file: failingRead("ENOENT: no such file") },
      env: { MUONROI_TOOL_FAILURE_LOOP_N: "2" },
    });
    expect((run.result as { failureLoop?: string }).failureLoop).toContain("tool-failure-loop");
    expectOneRowPerCall(run, 2);
  });
});
