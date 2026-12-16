/**
 * F4 — council calls reuse the prompt cache.
 *
 * Council generate/debate/research used to send the RESOLVE-time
 * `runtime.providerOptions`, built without a session id, so no
 * `openai.promptCacheKey` reached the wire and the ChatGPT-OAuth wrapper had
 * nothing to turn into `session-id`/`thread-id` (councilprobe-3: every council
 * generate/debate call 0 cached tokens). The fix routes every council call
 * through the per-turn path (`buildTurnProviderOptions` + `cacheSessionId`)
 * with the seed `council:<sessionId>:<modelId>`.
 *
 * Measured shared prefixes (task-F4F5-report.md): leader evaluate r1→r2 2,494
 * tokens; a member's follow-up r2→r3 5,637 tokens; identical retries the whole
 * request — all ≥1024, so a stable key per model is what lets them hit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FORKABLE_BASH = { fork: () => ({ cleanup: async () => {} }) };
const FINISH = { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 1 } };

let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "council-cache-key-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_CACHE_AFFINITY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function setup(ids: { sessionId?: string | undefined; cacheSessionId?: string } = { sessionId: "sess-1" }) {
  const captured: Array<Record<string, unknown>> = [];
  const resolveOpts: Array<{ modelId: string; opts: Record<string, unknown> | undefined }> = [];
  vi.doMock("ai", async (importOriginal) => ({
    ...(await importOriginal<typeof import("ai")>()),
    streamText: vi.fn().mockImplementation((args: Record<string, unknown>) => {
      captured.push(args);
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", text: "ok" };
          yield FINISH;
        })(),
      };
    }),
  }));
  vi.doMock("../../providers/runtime.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../providers/runtime.js")>()),
    hasProviderFactory: () => true,
    detectProviderForModel: () => "openai",
    resolveModelRuntime: vi.fn((modelId: string, opts?: Record<string, unknown>) => {
      resolveOpts.push({ modelId, opts });
      return {
        model: {},
        modelId,
        modelInfo: { id: modelId, provider: "openai" },
        // Factory default merged at resolve time (OAuth `store: false`) — must survive.
        providerOptions: { openai: { store: false } },
      };
    }),
  }));
  const recordUsageEvent = vi.fn();
  vi.doMock("../../storage/index.js", () => ({ logInteraction: vi.fn(), recordUsageEvent }));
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
  const keyOf = (i: number) =>
    ((captured[i]?.providerOptions as Record<string, Record<string, unknown>> | undefined)?.openai ?? {})
      .promptCacheKey as string | undefined;
  return { llm, captured, resolveOpts, keyOf, computePromptCacheKey, recordUsageEvent };
}

describe("council prompt-cache key (F4)", () => {
  it("generate, debate and research of one model carry the same council promptCacheKey", async () => {
    const { llm, captured, resolveOpts, keyOf, computePromptCacheKey } = await setup();
    await llm.generate("model-a", "sys", "prompt");
    await llm.debate("model-a", "sys", "prompt");
    await llm.research("model-a", "topic", "");

    const expected = computePromptCacheKey("council:sess-1:model-a");
    expect(expected).toBeDefined();
    expect(captured).toHaveLength(3);
    expect([keyOf(0), keyOf(1), keyOf(2)]).toEqual([expected, expected, expected]);
    // Resolve-time factory defaults are kept under the per-turn options.
    for (const args of captured) {
      expect((args.providerOptions as Record<string, Record<string, unknown>>).openai.store).toBe(false);
    }
    // Same seed reaches the provider-agnostic cacheAffinity seam (headers).
    expect(resolveOpts.map((r) => r.opts?.cacheSessionId)).toEqual([
      "council:sess-1:model-a",
      "council:sess-1:model-a",
      "council:sess-1:model-a",
    ]);
    // Metering attribution unchanged.
    expect(resolveOpts.every((r) => r.opts?.stage === "council" && r.opts?.sessionId === "sess-1")).toBe(true);
  });

  it("detached council (no session) seeds the key from cacheSessionId; usage keeps the real sessionId", async () => {
    const { llm, captured, resolveOpts, keyOf, computePromptCacheKey, recordUsageEvent } = await setup({
      sessionId: undefined,
      cacheSessionId: "host-seed",
    });
    await llm.generate("model-a", "sys", "prompt");
    await llm.debate("model-a", "sys", "prompt");
    await llm.research("model-a", "topic", "");

    const expected = computePromptCacheKey("council:host-seed:model-a");
    expect(expected).toBeDefined();
    expect(captured).toHaveLength(3);
    expect([keyOf(0), keyOf(1), keyOf(2)]).toEqual([expected, expected, expected]);
    expect(resolveOpts.map((r) => r.opts?.cacheSessionId)).toEqual([
      "council:host-seed:model-a",
      "council:host-seed:model-a",
      "council:host-seed:model-a",
    ]);
    // The seed must never leak into attribution: sessionId stays undefined.
    expect(resolveOpts.every((r) => r.opts?.sessionId === undefined)).toBe(true);
    for (const [event] of recordUsageEvent.mock.calls) {
      expect(JSON.stringify(event)).not.toContain("host-seed");
    }
  });

  it("an explicit cacheSessionId overrides sessionId as the seed but not as the attribution id", async () => {
    const { llm, resolveOpts } = await setup({ sessionId: "sess-1", cacheSessionId: "other" });
    await llm.generate("model-a", "sys", "prompt");
    expect(resolveOpts[0]?.opts?.cacheSessionId).toBe("council:other:model-a");
    expect(resolveOpts[0]?.opts?.sessionId).toBe("sess-1");
  });

  it("different models get different keys", async () => {
    const { llm, keyOf } = await setup();
    await llm.generate("model-a", "sys", "prompt");
    await llm.generate("model-b", "sys", "prompt");
    expect(keyOf(0)).toBeDefined();
    expect(keyOf(1)).toBeDefined();
    expect(keyOf(0)).not.toBe(keyOf(1));
  });

  it("MUONROI_CACHE_AFFINITY=0 removes the council key (resolve-time options only)", async () => {
    vi.stubEnv("MUONROI_CACHE_AFFINITY", "0");
    const { llm, captured, resolveOpts, keyOf } = await setup();
    await llm.generate("model-a", "sys", "prompt");
    await llm.debate("model-a", "sys", "prompt");
    expect(keyOf(0)).toBeUndefined();
    expect(keyOf(1)).toBeUndefined();
    expect(captured[0]?.providerOptions).toEqual({ openai: { store: false } });
    expect(resolveOpts.every((r) => r.opts?.cacheSessionId === undefined)).toBe(true);
  });
});
