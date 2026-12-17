/**
 * FC3 — ONE price formula. The per-council cost record (councilCallCostUsd) and the
 * cost log's estimatedUsd (logCouncilCost) disagreed on any call with cache reads:
 * the log priced every input token at the full input rate (projectCostUSD ignores
 * cached tokens), the record discounted cached tokens. Live probe: generate $0.431
 * (log) vs $0.357 (record) over the same 8 calls; calls without cache agreed.
 *
 * Fixed usage + catalog price: 1,000,000 input of which 800,000 cached, 100,000 output,
 * at input $2 / cached $0.50 / output $8 per million:
 *   200,000*2 + 800,000*0.5 + 100,000*8 = 400,000 + 400,000 + 800,000 = 1,600,000 µ$ = $1.60
 * The cache-blind figure would be 1,000,000*2 + 100,000*8 = $2.80. Providers bill cached
 * input at the cached rate, so $1.60 is the correct one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const FORKABLE_BASH = { fork: () => ({ cleanup: async () => {} }) };
const SCHEMA = z.object({ name: z.string() });
let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "council-cost-formula-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("council cost: record and cost log use one formula", () => {
  it("cached input is billed at the cached rate in BOTH the record and the cost-log estimate", async () => {
    const model = new MockLanguageModelV3({
      provider: "openai",
      modelId: "model-a",
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: JSON.stringify({ name: "x" }) });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage: {
                inputTokens: { total: 1_000_000, noCache: 200_000, cacheRead: 800_000, cacheWrite: undefined },
                outputTokens: { total: 100_000, text: 100_000, reasoning: undefined },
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
    vi.doMock("../../models/registry.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../models/registry.js")>()),
      getModelInfo: (id: string) => ({
        id,
        provider: "openai",
        inputPrice: 2,
        cachedInputPrice: 0.5,
        outputPrice: 8,
      }),
    }));
    const appendCostLog = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../../usage/cost-log.js", () => ({ appendCostLog }));
    vi.doMock("../../storage/index.js", () => ({ logInteraction: vi.fn(), recordUsageEvent: vi.fn() }));
    vi.doMock("../../tools/registry.js", () => ({ createBuiltinTools: vi.fn().mockReturnValue({}) }));
    vi.doMock("../../mcp/runtime.js", () => ({
      buildMcpToolSet: vi
        .fn()
        .mockResolvedValue({ tools: {}, errors: [], close: vi.fn().mockResolvedValue(undefined) }),
    }));
    const { createCouncilLLM } = await import("../llm.js");
    const stats = { calls: 0, startMs: Date.now(), phases: [] as unknown[] } as { cost?: { usd: number } };
    // biome-ignore lint/suspicious/noExplicitAny: minimal BashTool/mode/stats stubs
    const llm = createCouncilLLM(FORKABLE_BASH as any, "agent" as any, "sess-1", stats as any);
    await llm.generateStructured?.("model-a", "sys", "prompt", SCHEMA);

    expect(stats.cost?.usd).toBeCloseTo(1.6, 6);
    expect(appendCostLog).toHaveBeenCalledTimes(1);
    expect(appendCostLog.mock.calls[0]?.[0].estimatedUsd).toBeCloseTo(1.6, 6);
  });
});
