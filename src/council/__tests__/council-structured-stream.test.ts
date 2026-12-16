/**
 * F9 — the structured debate plan must STREAM and carry the council cache key.
 *
 * Wire capture (probes 4-8) of the planner's old `generateObject` call against
 * https://chatgpt.com/backend-api/codex/responses: the request went out with
 * `text.format = json_schema` but non-stream, and the backend answered
 * HTTP 400 `{"detail":"Stream must be set to true"}` every time, so the planner
 * always burned a second call on the schema-feedback retry. Every other council
 * call streams and carries `council:<session>:<model>`; `generateStructured`
 * does the same through `streamText` + `Output.object`.
 *
 * The mock model REJECTS `doGenerate` exactly like the codex backend rejects a
 * non-stream request, so a regression to a non-streaming call fails here.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const FORKABLE_BASH = { fork: () => ({ cleanup: async () => {} }) };
const SCHEMA = z.object({ name: z.string(), count: z.number() });
const JSON_TEXT = JSON.stringify({ name: "plan", count: 2 });

let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "council-structured-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_CACHE_AFFINITY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function setup(ids: { sessionId?: string | undefined; cacheSessionId?: string } = { sessionId: "sess-1" }) {
  const resolveOpts: Array<Record<string, unknown> | undefined> = [];
  const model = new MockLanguageModelV3({
    provider: "openai",
    modelId: "model-a",
    doGenerate: async () => {
      throw new Error("Stream must be set to true");
    },
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({ type: "text-delta", id: "t1", delta: JSON_TEXT });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 5, text: 5, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    }),
  });
  vi.doMock("../../providers/runtime.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../providers/runtime.js")>()),
    hasProviderFactory: () => true,
    detectProviderForModel: () => "openai",
    resolveModelRuntime: vi.fn((modelId: string, opts?: Record<string, unknown>) => {
      resolveOpts.push(opts);
      return {
        model,
        modelId,
        modelInfo: { id: modelId, provider: "openai" },
        // Factory default merged at resolve time (OAuth `store: false`) — must survive.
        providerOptions: { openai: { store: false } },
      };
    }),
  }));
  vi.doMock("../../storage/index.js", () => ({ logInteraction: vi.fn(), recordUsageEvent: vi.fn() }));
  vi.doMock("../../usage/cost-log.js", () => ({ appendCostLog: vi.fn().mockResolvedValue(undefined) }));
  vi.doMock("../../tools/registry.js", () => ({ createBuiltinTools: vi.fn().mockReturnValue({}) }));
  vi.doMock("../../mcp/runtime.js", () => ({
    buildMcpToolSet: vi.fn().mockResolvedValue({ tools: {}, errors: [], close: vi.fn().mockResolvedValue(undefined) }),
  }));
  const { createCouncilLLM } = await import("../llm.js");
  const { computePromptCacheKey } = await import("../../providers/runtime.js");
  const stats = { calls: 0, startMs: Date.now(), phases: [] };
  // biome-ignore lint/suspicious/noExplicitAny: minimal BashTool/mode stubs
  const llm = createCouncilLLM(
    FORKABLE_BASH as any,
    "agent" as any,
    ids.sessionId,
    stats,
    undefined,
    ids.cacheSessionId,
  );
  const openaiOptions = (i: number) =>
    (model.doStreamCalls[i]?.providerOptions as Record<string, Record<string, unknown>> | undefined)?.openai;
  return { llm, model, resolveOpts, computePromptCacheKey, openaiOptions };
}

describe("F9 — CouncilLLM.generateStructured", () => {
  it("streams the structured call (never doGenerate) and returns the parsed object", async () => {
    const { llm, model } = await setup();
    const out = await llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA);

    expect(out).toEqual({ name: "plan", count: 2 });
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(model.doStreamCalls).toHaveLength(1);
    // The structured-output contract still reaches the provider.
    expect(model.doStreamCalls[0]?.responseFormat?.type).toBe("json");
  });

  it("carries the council cache key and stage through the same runtime path as generate/debate", async () => {
    const { llm, resolveOpts, computePromptCacheKey, openaiOptions } = await setup();
    await llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA);

    const expected = computePromptCacheKey("council:sess-1:model-a");
    expect(expected).toBeDefined();
    expect(openaiOptions(0)?.promptCacheKey).toBe(expected);
    // Resolve-time factory default (OAuth store:false) survives under the per-turn options.
    expect(openaiOptions(0)?.store).toBe(false);
    expect(resolveOpts[0]).toMatchObject({
      stage: "council",
      sessionId: "sess-1",
      cacheSessionId: "council:sess-1:model-a",
    });
  });

  it("a detached council seeds the key from cacheSessionId and keeps sessionId undefined", async () => {
    const { llm, resolveOpts, computePromptCacheKey, openaiOptions } = await setup({
      sessionId: undefined,
      cacheSessionId: "host-seed",
    });
    await llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA);

    expect(openaiOptions(0)?.promptCacheKey).toBe(computePromptCacheKey("council:host-seed:model-a"));
    expect(resolveOpts[0]?.sessionId).toBeUndefined();
  });

  it("forwards the caller's abort signal", async () => {
    const { llm, model } = await setup();
    const ac = new AbortController();
    await llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA, ac.signal);
    expect(model.doStreamCalls[0]?.abortSignal).toBeDefined();
    ac.abort(new Error("esc"));
    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(true);
  });

  it("rejects when the streamed text does not satisfy the schema", async () => {
    const { llm, model } = await setup();
    // Re-point the stream at an invalid payload.
    model.doStream = async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({ type: "text-delta", id: "t1", delta: '{"name":1}' });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    });
    await expect(llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA)).rejects.toThrow();
  });
});
