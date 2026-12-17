/**
 * N1 — compaction usage kept only prompt/completion tokens, so every
 * `source='compaction'` usage_events row recorded cache_read=0 for every
 * provider (DB: step-3.7-flash 239 compaction rows / 0 cache reads while its
 * message rows show 13.8M). The summary call's cache fields must reach both
 * usage_events and the compaction's own cost-log row.
 *
 * Only the provider transport (`generateTextStreamed`) is mocked, so the real
 * `summarizeConversation` -> `compactForContext` chain is exercised.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { reportDays, reportRows } from "../../usage/report-history.js";

const reply = vi.hoisted(() => ({
  usage: {} as Record<string, unknown>,
  steps: undefined as Array<{ usage?: unknown; providerMetadata?: unknown }> | undefined,
}));

vi.mock("../../providers/streamed-generate.js", () => ({
  generateTextStreamed: vi.fn(async (args: { model: { modelId?: string } }) => ({
    text: `real summary from ${String(args.model?.modelId ?? "unknown")}`,
    finishReason: "stop",
    usage: reply.usage,
    steps: reply.steps,
    toolCalls: [],
  })),
}));

vi.mock("../compaction.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compaction.js")>();
  return { ...actual, proposeCompaction: vi.fn(async () => null) };
});

import { __resetCompactionModelCooldownForTests } from "../compaction-model-cooldown.js";
import { Agent } from "../orchestrator.js";

const COMPACT_MODEL = "deepseek-v4-flash"; // catalog fixtures' "fast" tier
const MAIN_MODEL = "deepseek-v4-pro";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

beforeEach(() => {
  __resetCompactionModelCooldownForTests();
  reply.steps = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  try {
    closeDatabase();
  } catch (err) {
    console.debug(`[compaction-cache-usage.test] closeDatabase: ${(err as Error).message}`);
  }
});

async function compact(): Promise<Agent> {
  const agent = new Agent("sk-dummy", undefined, MAIN_MODEL, undefined, {
    persistSession: true,
    executionRole: "infrastructure",
  });
  // biome-ignore lint/suspicious/noExplicitAny: private state is the pragmatic seam (mirrors compaction-empty-summary.test.ts)
  const a = agent as any;
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (let i = 0; i < 60; i++) {
    out.push({ role: "user", content: `Question ${i}: ${"detail ".repeat(2000)}` });
    out.push({ role: "assistant", content: `Answer ${i}: ${"context ".repeat(2000)}` });
  }
  a.getConversationForTest().restore(
    out,
    out.map((_, i) => i + 1),
  );
  await a.compactForContext(
    "deepseek",
    "You are a helpful assistant.",
    8000,
    new AbortController().signal,
    undefined,
    true,
  );
  return agent;
}

function compactionUsageRow(agent: Agent) {
  return getDatabase()
    .prepare(
      "SELECT input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens FROM usage_events WHERE session_id = ? AND source = 'compaction' ORDER BY id DESC LIMIT 1",
    )
    .get(agent.getSessionId()!) as Record<string, number> | undefined;
}

describe("compaction records cache read/write tokens (N1)", () => {
  it("standard AI SDK cache fields reach usage_events", async () => {
    reply.usage = {
      inputTokens: 50_000,
      outputTokens: 900,
      cachedInputTokens: 30_000,
      inputTokenDetails: { cacheReadTokens: 30_000, cacheWriteTokens: 4_000 },
    };
    const agent = await compact();
    expect(compactionUsageRow(agent)).toEqual({
      input_tokens: 50_000,
      output_tokens: 900,
      cache_read_tokens: 30_000,
      cache_creation_tokens: 4_000,
    });
  }, 15_000);

  it("raw-only fields carried by finish-step usage (StepFun top-level cached_tokens) are read", async () => {
    // totalUsage drops `raw` (ai addLanguageModelUsage); the per-step usage keeps it.
    reply.usage = { inputTokens: 20_000, outputTokens: 500, cachedInputTokens: 0 };
    reply.steps = [{ usage: { inputTokens: 20_000, cachedInputTokens: 0, raw: { cached_tokens: 12_288 } } }];
    const agent = await compact();
    expect(compactionUsageRow(agent)?.cache_read_tokens).toBe(12_288);
  }, 15_000);

  it("the compaction cost-log row carries cachedInputTokens and cacheCreationTokens", async () => {
    // The suite-pinned MUONROI_CLI_HOME (vitest-setup.ts) — no temp home to remove
    // while compactForContext's late EE offline-queue writes are still in flight.
    const startedAt = Date.now();
    reply.usage = {
      inputTokens: 50_000,
      outputTokens: 900,
      cachedInputTokens: 30_000,
      inputTokenDetails: { cacheReadTokens: 30_000, cacheWriteTokens: 4_000 },
    };
    await compact();
    let rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 50 && rows.length === 0; i++) {
      rows = reportDays("cost")
        .flatMap((day) => reportRows<Record<string, unknown>>("cost", day))
        .filter((r) => r.callsite === "orchestrator.compaction" && Number(r.ts) >= startedAt);
      if (rows.length === 0) await new Promise((r) => setTimeout(r, 20));
    }
    expect(rows.map((r) => [r.model, r.cachedInputTokens, r.cacheCreationTokens])).toEqual([
      [COMPACT_MODEL, 30_000, 4_000],
    ]);
  }, 15_000);
});
