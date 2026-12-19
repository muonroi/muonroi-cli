/**
 * Golden transcripts for executeToolEngine's RECOVERY paths (tool-engine.ts):
 * time-to-first-byte stall re-prompt, mid-loop stall continuation, stall
 * rescue, error-part retry and surfacing, thrown transient retry, and thrown
 * context-overflow recovery. Each test pins the whole observable turn —
 * yielded chunks, runtime events, logged interactions, agent rounds — so the
 * phase-2 module split can prove every move commit behaviour-preserving.
 */
import { APICallError } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { type StreamChunks, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import * as settings from "../../utils/settings.js";
import { runGolden, stallRound } from "./engine-transcript.js";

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
    throw new Error("[engine-golden-recovery] proxyVision must not run in tests: it calls real providers");
  },
}));

const read = (id: string) =>
  toolCallStream({ toolCallId: id, toolName: "read_file", input: { file_path: "fixture.txt" } });

function errorPart(statusCode: number, message: string): StreamChunks {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "error",
      error: new APICallError({
        message,
        url: "https://provider.invalid/v1/chat/completions",
        requestBodyValues: {},
        statusCode,
        isRetryable: statusCode >= 500,
      }),
    },
  ] as unknown as StreamChunks;
}

/** Fast provider watchdog: a `stall` round trips it after 300 ms instead of 120 s. */
function fastStallWatchdog(): () => void {
  const stallSpy = vi.spyOn(settings, "getProviderStallTimeoutMs").mockReturnValue(300);
  const progressSpy = vi.spyOn(settings, "getProviderProgressTimeoutMs").mockReturnValue(60_000);
  return () => {
    stallSpy.mockRestore();
    progressSpy.mockRestore();
  };
}

/**
 * Throws `err` from the FIRST provider-watchdog arm only — a statement inside
 * the attempt's try block, so the error reaches the thrown-error handler exactly
 * as a failing request would. Later attempts arm normally.
 */
function throwOnFirstArm(err: Error): () => void {
  const real = settings.getProviderStallTimeoutMs;
  const spy = vi
    .spyOn(settings, "getProviderStallTimeoutMs")
    .mockImplementationOnce(() => {
      throw err;
    })
    .mockImplementation(() => real());
  return () => spy.mockRestore();
}

describe("executeToolEngine golden — recovery paths", () => {
  it("re-prompts a provider that never sent a first byte", async () => {
    const run = await runGolden({
      streams: [stallRound(60_000), textOnlyStream("TTFB_DONE")],
      before: fastStallWatchdog,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 2,
        "events": [
          "stream-retry#1:TimeoutError:provider-stall (no first byte) — re-prompting",
          "toast:Model stalled — re-prompting (attempt 1/1)…",
        ],
        "interactions": [
          "error/provider-stall",
          "stream_retry",
          "f6_synthesis",
        ],
        "transcript": [
          "content:"TTFB_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("resumes from completed steps when an inter-step request stalls", async () => {
    const run = await runGolden({
      streams: [read("m1"), stallRound(60_000), textOnlyStream("MIDLOOP_DONE")],
      before: fastStallWatchdog,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 3,
        "events": [
          "stream-retry#1:TimeoutError:provider-stall (mid-loop) — resuming from completed steps",
          "toast:Model stalled mid-task — resuming (attempt 1/1)…",
        ],
        "interactions": [
          "tool_call/read_file",
          "tool_result/read_file",
          "error/provider-stall",
          "stream_retry",
          "f6_synthesis",
        ],
        "transcript": [
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "content:"MIDLOOP_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("rescues an answer from gathered tool results when no retry is left", async () => {
    const run = await runGolden({
      streams: [read("r1"), stallRound(60_000), textOnlyStream("RESCUED_ANSWER")],
      extraEnv: { MUONROI_PROVIDER_STALL_RETRIES: "0" },
      before: fastStallWatchdog,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 2,
        "events": [],
        "interactions": [
          "tool_call/read_file",
          "tool_result/read_file",
          "error/provider-stall",
          "stall_rescue",
        ],
        "transcript": [
          "tool_calls:read_file",
          "tool_result:read_file:ok",
          "content:"RESCUED_ANSWER\\n\\n[Note: the model connection stalled; the answer above is a best-effort synthesis from the tool results gathered before the stall and may be incomplete.]"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("surfaces the stall error when nothing can be rescued", async () => {
    const run = await runGolden({
      streams: [stallRound(60_000), textOnlyStream("NEVER_SERVED")],
      extraEnv: { MUONROI_PROVIDER_STALL_RETRIES: "0" },
      before: fastStallWatchdog,
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 1,
        "events": [],
        "interactions": [
          "error/provider-stall",
        ],
        "transcript": [
          "error:"Model not responding — no output received within the stall timeout. The provider may be out of balance, rate-limited, or unreachable. Tune MUONROI_PROVIDER_STALL_TIMEOUT_MS (0 disables) or switch model/provider."",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("retries a transient error part that arrives before any content", async () => {
    const run = await runGolden({
      streams: [errorPart(503, "Service Unavailable"), textOnlyStream("PART_RETRY_DONE")],
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 2,
        "events": [
          "stream-retry#1:AI_APICallError:Service Unavailable",
        ],
        "interactions": [
          "stream_retry",
          "f6_synthesis",
        ],
        "transcript": [
          "content:"PART_RETRY_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("surfaces a non-transient error part", async () => {
    const run = await runGolden({ streams: [errorPart(400, "Bad request: invalid field")] });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 1,
        "events": [],
        "interactions": [
          "error/api",
          "f6_synthesis",
        ],
        "transcript": [
          "error:"The provider rejected this request as invalid — usually a parameter or model it doesn't support. Try switching models with \`-m <model>\`, or simplify the request and retry."",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("retries a thrown transient error", async () => {
    const run = await runGolden({
      streams: [textOnlyStream("THROWN_RETRY_DONE")],
      before: () => throwOnFirstArm(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })),
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 1,
        "events": [
          "stream-retry#1:Error:fetch failed",
        ],
        "interactions": [
          "stream_retry",
          "f6_synthesis",
        ],
        "transcript": [
          "content:"THROWN_RETRY_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("recovers once from a thrown context overflow", async () => {
    const run = await runGolden({
      streams: [textOnlyStream("OVERFLOW_DONE")],
      before: () => throwOnFirstArm(new Error("This model's maximum context length is 8192 tokens")),
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 1,
        "events": [],
        "interactions": [
          "f6_synthesis",
        ],
        "transcript": [
          "content:"OVERFLOW_DONE"",
          "done",
        ],
      }
    `);
  }, 60_000);

  it("surfaces a thrown non-transient error", async () => {
    const run = await runGolden({
      streams: [textOnlyStream("NEVER_SERVED")],
      before: () => throwOnFirstArm(new Error("Bad request: unsupported parameter")),
    });
    expect(run).toMatchInlineSnapshot(`
      {
        "agentCalls": 0,
        "events": [],
        "interactions": [
          "error/turn_error",
        ],
        "transcript": [
          "error:"Bad request: unsupported parameter"",
          "done",
        ],
      }
    `);
  }, 60_000);
});
