/**
 * Cache-break detector wiring: every top-level `message` usage event (main
 * orchestrator loop and detached worker loop alike) goes through
 * Agent.recordUsage. Main sessions log an interaction_logs `cache_break` row;
 * detached workers (persistSession:false, no session) append a tagged cost-log
 * row so `usage forensics` / `flow-metrics` can attribute it to the parent.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { CACHE_BREAK_CALLSITE, setCostLogAttribution } from "../../usage/cost-log.js";
import { reportDays, reportRows } from "../../usage/report-history.js";
import { Agent } from "../orchestrator.js";

// Catalog fixture (tests/fixtures/catalog-server.ts) prices cached input for this model.
const MODEL = "deepseek-v4-pro";
// Catalog fixture model WITHOUT a cached-input price.
const UNPRICED_MODEL = "gpt-5.4";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

afterEach(() => {
  vi.unstubAllEnvs();
  setCostLogAttribution(null);
  try {
    closeDatabase();
  } catch (err) {
    console.debug(`[cache-break-wiring.test] closeDatabase: ${(err as Error).message}`);
  }
});

const rec = (agent: Agent, usage: Record<string, number>, model = MODEL) =>
  // biome-ignore lint/suspicious/noExplicitAny: recordUsage is private; it is the seam every loop calls.
  (agent as any).recordUsage(usage, "message", model, null);

function breakRows(agent: Agent) {
  return getDatabase()
    .prepare(
      "SELECT model, input_tokens, metadata_json FROM interaction_logs WHERE session_id = ? AND event_type = 'cache_break'",
    )
    .all(agent.getSessionId()!) as Array<{ model: string; input_tokens: number; metadata_json: string }>;
}

describe("cache-break detector wiring", () => {
  it("main session: a break logs one interaction_logs cache_break row", () => {
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 50_000 });
    rec(agent, { inputTokens: 61_000, outputTokens: 10, cacheReadTokens: 0 });
    const rows = breakRows(agent);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.model).toBe(MODEL);
    expect(rows[0]?.input_tokens).toBe(61_000);
    expect(JSON.parse(rows[0]!.metadata_json)).toMatchObject({ missedTokens: 60_000, prevInputTokens: 60_000 });
  });

  it("catalog-priced model with 0 reads from call 1 (cache defeated from the start) is reported", () => {
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 0 });
    rec(agent, { inputTokens: 61_000, outputTokens: 10, cacheReadTokens: 0 });
    expect(breakRows(agent)).toHaveLength(1);
  });

  it("model without a catalog cache price that never reads cache: no breaks", () => {
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 0 }, UNPRICED_MODEL);
    rec(agent, { inputTokens: 61_000, outputTokens: 10, cacheReadTokens: 0 }, UNPRICED_MODEL);
    rec(agent, { inputTokens: 62_000, outputTokens: 10, cacheReadTokens: 0 }, UNPRICED_MODEL);
    expect(breakRows(agent)).toHaveLength(0);
  });

  it("uncatalogued model arms after its first read > 0", () => {
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    const unknown = "uncatalogued-fixture-model";
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 0 }, unknown);
    rec(agent, { inputTokens: 61_000, outputTokens: 10, cacheReadTokens: 0 }, unknown);
    expect(breakRows(agent)).toHaveLength(0);
    rec(agent, { inputTokens: 62_000, outputTokens: 10, cacheReadTokens: 60_000 }, unknown);
    rec(agent, { inputTokens: 63_000, outputTokens: 10, cacheReadTokens: 0 }, unknown);
    expect(breakRows(agent)).toHaveLength(1);
  });

  it("a deliberate compaction silences the next call only", () => {
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 50_000 });
    agent.noteCacheCompaction();
    rec(agent, { inputTokens: 20_000, outputTokens: 10, cacheReadTokens: 0 });
    expect(breakRows(agent)).toHaveLength(0);
    rec(agent, { inputTokens: 21_000, outputTokens: 10, cacheReadTokens: 0 });
    expect(breakRows(agent)).toHaveLength(1);
  });

  it("kill switch MUONROI_CACHE_BREAK_DETECTOR=0 disables logging", () => {
    vi.stubEnv("MUONROI_CACHE_BREAK_DETECTOR", "0");
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 50_000 });
    rec(agent, { inputTokens: 61_000, outputTokens: 10, cacheReadTokens: 0 });
    expect(breakRows(agent)).toHaveLength(0);
  });

  it("detached worker (no session): a tagged cost-log row, zero spend", async () => {
    // Reads the suite-pinned MUONROI_CLI_HOME (vitest-setup.ts); a unique delegation id isolates the row.
    const delegationId = `job-${Date.now()}`;
    setCostLogAttribution({ parentSessionId: "parent-1", delegationId });
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: false });
    rec(agent, { inputTokens: 60_000, outputTokens: 10, cacheReadTokens: 50_000 });
    rec(agent, { inputTokens: 61_000, outputTokens: 10, cacheReadTokens: 0 });
    let rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 50 && rows.length === 0; i++) {
      rows = reportDays("cost")
        .flatMap((day) => reportRows<Record<string, unknown>>("cost", day))
        .filter((r) => r.callsite === CACHE_BREAK_CALLSITE && r.delegationId === delegationId);
      if (rows.length === 0) await new Promise((r) => setTimeout(r, 20));
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: MODEL,
      estimatedUsd: 0,
      parentSessionId: "parent-1",
      delegationId,
      cacheBreakMissedTokens: 60_000,
    });
  });
});
