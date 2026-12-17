/**
 * A structured call whose streamed text fails schema validation was still BILLED
 * by the provider (the stream finished with usage), but usage was recorded only on
 * success, so a failed attempt vanished from usage_events / the cost log / the
 * per-council cost record. The failed attempt must be recorded, and the error
 * must still reach the caller.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const FORKABLE_BASH = { fork: () => ({ cleanup: async () => {} }) };
const SCHEMA = z.object({ name: z.string(), count: z.number() });
let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "council-structured-fail-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function setup(text: string) {
  const model = new MockLanguageModelV3({
    provider: "openai",
    modelId: "model-a",
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({ type: "text-delta", id: "t1", delta: text });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: { total: 1200, noCache: 1200, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 340, text: 340, reasoning: undefined },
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
    resolveModelRuntime: vi.fn((modelId: string) => ({
      model,
      modelId,
      modelInfo: { id: modelId, provider: "openai" },
      providerOptions: {},
    })),
  }));
  const recordUsageEvent = vi.fn();
  vi.doMock("../../storage/index.js", () => ({ logInteraction: vi.fn(), recordUsageEvent }));
  vi.doMock("../../usage/cost-log.js", () => ({ appendCostLog: vi.fn().mockResolvedValue(undefined) }));
  vi.doMock("../../tools/registry.js", () => ({ createBuiltinTools: vi.fn().mockReturnValue({}) }));
  vi.doMock("../../mcp/runtime.js", () => ({
    buildMcpToolSet: vi.fn().mockResolvedValue({ tools: {}, errors: [], close: vi.fn().mockResolvedValue(undefined) }),
  }));
  const { createCouncilLLM } = await import("../llm.js");
  const stats = { calls: 0, startMs: Date.now(), phases: [] as unknown[] };
  // biome-ignore lint/suspicious/noExplicitAny: minimal BashTool/mode stubs
  const llm = createCouncilLLM(FORKABLE_BASH as any, "agent" as any, "sess-1", stats as any);
  return { llm, stats, recordUsageEvent };
}

describe("generateStructured billing on a schema-validation failure", () => {
  it("records the billed usage of the failed attempt and still throws", async () => {
    const { llm, stats, recordUsageEvent } = await setup("this is not json");
    const onUsage = vi.fn();
    await expect(llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA, undefined, onUsage)).rejects.toThrow();

    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0]?.[0]).toMatchObject({ inputTokens: 1200, outputTokens: 340 });
    expect(recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(recordUsageEvent.mock.calls[0]?.[3]).toMatchObject({ inputTokens: 1200, outputTokens: 340 });
    expect(stats.calls).toBe(1);
  });

  it("a successful call is still recorded exactly once", async () => {
    const { llm, recordUsageEvent } = await setup(JSON.stringify({ name: "ok", count: 1 }));
    await expect(llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA)).resolves.toEqual({
      name: "ok",
      count: 1,
    });
    expect(recordUsageEvent).toHaveBeenCalledTimes(1);
  });
});
