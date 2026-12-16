import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendCostLog } from "../usage/cost-log.js";
import { collectCostForensics, printCostForensics } from "./cost-forensics.js";

// Detached workers run with persistSession:false: their spend exists only in the
// cost log (tagged parentSessionId/delegationId), never in usage_events.

const fixture = vi.hoisted(() => ({
  sessionCreatedAt: "",
  /** interaction_logs cache_break rows of the main session. */
  mainBreaks: [] as Array<{ metadata_json: string | null; created_at: string }>,
  usage: [] as Array<{
    id: number;
    session_id: string;
    source: string;
    model: string;
    message_seq: number | null;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    cost_micros: number;
    created_at: string;
    provider_options_shape: string | null;
  }>,
}));

vi.mock("../storage/index.js", () => ({ getSessionChain: () => ["s1"] }));
vi.mock("../storage/session-experience-store.js", () => ({ selectSessionExperience: () => null }));
vi.mock("../storage/db.js", () => ({
  getDatabasePath: () => "/fixture/.muonroi-cli/muonroi.db",
  getDatabase: () => ({
    transaction: (fn: () => unknown) => fn,
    prepare: (sql: string) => ({
      get: () => {
        if (sql.includes("MIN(created_at)")) return { m: fixture.sessionCreatedAt };
        if (sql.includes("FROM sessions"))
          return { id: "s1", model: "deepseek-fixture", created_at: fixture.sessionCreatedAt };
        return undefined;
      },
      all: (...args: unknown[]) => {
        if (sql.includes("event_type = 'cache_break'")) {
          const until = args.at(-1) as string;
          return fixture.mainBreaks.filter((b) => b.created_at <= until);
        }
        if (sql.includes("FROM usage_events") && sql.includes("session_id IN")) {
          const until = args.at(-1) as string;
          return fixture.usage.filter((u) => u.created_at <= until);
        }
        if (sql.includes("FROM usage_events"))
          return fixture.usage.map((u) => ({
            model: u.model,
            inputTokens: u.input_tokens,
            createdAt: u.created_at,
          }));
        return [];
      },
    }),
  }),
}));

describe("cost forensics: detached job spend", () => {
  let home: string;
  let priorHome: string | undefined;
  const now = Date.now();
  const usageAt = new Date(now - 30 * 60_000).toISOString();

  const costRow = (over: Record<string, unknown>) =>
    appendCostLog(
      {
        ts: now - 60_000,
        provider: "p-worker",
        model: "m-worker",
        estimatedUsd: 0,
        callsite: "orchestrator.task",
        actualInputTokens: 0,
        cachedInputTokens: 0,
        actualOutputTokens: 10,
        ...over,
      } as never,
      home,
    );

  beforeEach(async () => {
    priorHome = process.env.MUONROI_CLI_HOME;
    home = mkdtempSync(join(tmpdir(), "forensics-workers-"));
    process.env.MUONROI_CLI_HOME = home;
    fixture.sessionCreatedAt = new Date(now - 45 * 60_000).toISOString();
    fixture.mainBreaks = [];
    fixture.usage = [
      {
        id: 1,
        session_id: "s1",
        source: "message",
        model: "deepseek-fixture",
        message_seq: 1,
        input_tokens: 1000,
        output_tokens: 50,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_micros: 1_000_000,
        created_at: usageAt,
        provider_options_shape: null,
      },
    ];
    await costRow({
      parentSessionId: "s1",
      delegationId: "d1",
      estimatedUsd: 0.3,
      actualInputTokens: 2001,
      cachedInputTokens: 1000,
    });
    await costRow({
      parentSessionId: "s1",
      delegationId: "d2",
      estimatedUsd: 0.2,
      actualInputTokens: 2002,
      cachedInputTokens: 0,
    });
    await costRow({ parentSessionId: "s2", delegationId: "d3", estimatedUsd: 0.5, actualInputTokens: 2003 });
  });

  afterEach(() => {
    if (priorHome === undefined) delete process.env.MUONROI_CLI_HOME;
    else process.env.MUONROI_CLI_HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("adds the session's tagged worker rows and ignores other sessions' rows", () => {
    const s = collectCostForensics("s1");
    expect(s.totalCostUsd).toBe(1.0);
    expect(s.workerCost?.usd).toBeCloseTo(0.5, 10);
    expect(s.workerCost?.runs).toBe(2);
    expect(s.workerCost?.exactRows).toBe(2);
    expect(s.workerCost?.inputTokens).toBe(4003);
    expect(s.workerCost?.cacheReadTokens).toBe(1000);
    expect(s.totalCostUsdInclWorkers).toBeCloseTo(1.5, 10);
  });

  it("respects the until cutoff", () => {
    const s = collectCostForensics("s1", { until: new Date(now - 120_000).toISOString() });
    expect(s.totalCostUsd).toBe(1.0);
    expect(s.workerCost?.usd).toBe(0);
    expect(s.workerCost?.runs).toBe(0);
    expect(s.totalCostUsdInclWorkers).toBe(1.0);
  });

  it("prints detached jobs and the inclusive total, and JSON carries both", () => {
    const s = collectCostForensics("s1");
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out.push(String(c));
      return true;
    });
    try {
      printCostForensics(s);
      printCostForensics(s, { json: true });
    } finally {
      spy.mockRestore();
    }
    const text = out.join("");
    expect(text).toContain("detached jobs: $0.50 · 2 runs · cache-read 25.0%");
    expect(text).toContain("total incl. detached jobs: $1.50");
    const json = JSON.parse(out.at(-1)!);
    expect(json.workerCost.runs).toBe(2);
    expect(json.totalCostUsdInclWorkers).toBeCloseTo(1.5, 10);
  });

  it("counts cache breaks per session: main interaction_logs rows + tagged worker rows (not worker spend)", async () => {
    fixture.mainBreaks = [
      { metadata_json: JSON.stringify({ missedTokens: 40_000 }), created_at: usageAt },
      { metadata_json: JSON.stringify({ missedTokens: 20_000 }), created_at: usageAt },
    ];
    await costRow({
      parentSessionId: "s1",
      delegationId: "d1",
      callsite: "orchestrator.cache_break",
      phase: "cache_break",
      actualInputTokens: undefined,
      actualOutputTokens: undefined,
      cachedInputTokens: undefined,
      cacheBreakMissedTokens: 10_000,
    });
    await costRow({
      parentSessionId: "s2",
      delegationId: "d3",
      callsite: "orchestrator.cache_break",
      cacheBreakMissedTokens: 99_999,
    });
    const s = collectCostForensics("s1");
    expect(s.cacheBreaks).toEqual({
      main: { count: 2, missedTokens: 60_000 },
      workers: { count: 1, missedTokens: 10_000 },
    });
    // A cache-break row is a diagnostic, not a worker call.
    expect(s.workerCost?.runs).toBe(2);
    expect(s.workerCost?.exactRows).toBe(2);
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out.push(String(c));
      return true;
    });
    try {
      printCostForensics(s);
    } finally {
      spy.mockRestore();
    }
    expect(out.join("")).toContain("cache breaks: 3 (missed ≈ 70,000 tokens) · main 2 · workers 1");
  });
});
