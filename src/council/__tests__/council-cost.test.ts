/**
 * FC3 — per-council $ visibility and budget guard.
 *
 * Pins the pure helpers (pricing, accumulation, deltas, budget resolution, guard,
 * result line) and the llm wiring: every paid call lands in `stats.cost` from the
 * same usage `recordCouncilUsage` records, with or without a session id.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../models/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../models/registry.js")>()),
  getModelInfo: (id: string) =>
    id === "unpriced" ? undefined : { inputPrice: 1, outputPrice: 2, cachedInputPrice: 0.1, id },
}));

const userSettings: { councilMaxUsd?: number } = {};
vi.mock("../../utils/settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/settings.js")>()),
  loadUserSettings: () => ({ ...userSettings }),
}));

import { runInIdealScope } from "../../utils/ideal-run-scope.js";
import {
  addCouncilCallCost,
  appendCouncilCostLine,
  councilCallCostUsd,
  councilCostDelta,
  createCouncilBudgetGuard,
  DEFAULT_COUNCIL_MAX_USD,
  formatCouncilCostLine,
  resolveCouncilMaxUsd,
  snapshotCouncilCost,
} from "../cost.js";
import type { CouncilStats } from "../types.js";

const freshStats = (): CouncilStats => ({ calls: 0, startMs: Date.now(), phases: [] });

describe("councilCallCostUsd", () => {
  it("prices cached input at the cached rate, the rest at the input rate, from the catalog", () => {
    // (600 * 1 + 400 * 0.1 + 200 * 2) / 1e6 — identical to recordCouncilUsage's StatusBar math.
    expect(councilCallCostUsd("m", { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 400 })).toBeCloseTo(
      0.00104,
      8,
    );
  });

  it("costs 0 for a model with no catalog price instead of inventing one", () => {
    expect(councilCallCostUsd("unpriced", { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0 })).toBe(0);
  });
});

describe("addCouncilCallCost / snapshot / delta", () => {
  it("accumulates usd, tokens and per-phase calls on the stats object", () => {
    const stats = freshStats();
    addCouncilCallCost(stats, "research", "m", { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 });
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 0, outputTokens: 500_000, cachedInputTokens: 0 });
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 });
    expect(stats.cost?.usd).toBeCloseTo(1 + 1 + 0.1, 8);
    expect(stats.cost).toMatchObject({ inputTokens: 2_000_000, cachedInputTokens: 1_000_000, outputTokens: 500_000 });
    expect(stats.cost?.byPhase.research).toMatchObject({ calls: 1 });
    expect(stats.cost?.byPhase.debate?.calls).toBe(2);
    expect(stats.cost?.byPhase.debate?.usd).toBeCloseTo(1.1, 8);
  });

  it("a snapshot is a copy a later call cannot mutate; a delta isolates one council on a shared stats object", () => {
    const stats = freshStats();
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 });
    const before = snapshotCouncilCost(stats);
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 2_000_000, outputTokens: 0, cachedInputTokens: 0 });
    addCouncilCallCost(stats, "research", "m", { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 });
    expect(before.usd).toBe(1);
    const delta = councilCostDelta(before, snapshotCouncilCost(stats));
    expect(delta.usd).toBeCloseTo(3, 8);
    expect(delta.byPhase.debate).toMatchObject({ calls: 1 });
    expect(delta.byPhase.research).toMatchObject({ calls: 1 });
  });
});

describe("resolveCouncilMaxUsd", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete userSettings.councilMaxUsd;
  });

  it("defaults to 2.50", () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "");
    expect(DEFAULT_COUNCIL_MAX_USD).toBe(2.5);
    expect(resolveCouncilMaxUsd()).toBe(2.5);
  });

  it("env overrides; 0 disables; junk and negatives fall through to the default", () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "1.25");
    expect(resolveCouncilMaxUsd()).toBe(1.25);
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "0");
    expect(resolveCouncilMaxUsd()).toBe(0);
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "abc");
    expect(resolveCouncilMaxUsd()).toBe(2.5);
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "-3");
    expect(resolveCouncilMaxUsd()).toBe(2.5);
  });
});

describe("resolveCouncilMaxUsd — /ideal is exempt by default (user decision: /ideal has no limits)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete userSettings.councilMaxUsd;
  });

  it("is disabled inside an /ideal run when the user set nothing", () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "");
    expect(resolveCouncilMaxUsd()).toBe(2.5);
    expect(runInIdealScope(() => resolveCouncilMaxUsd())).toBe(0);
  });

  it("an explicit env value still applies inside /ideal", () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "1.5");
    expect(runInIdealScope(() => resolveCouncilMaxUsd())).toBe(1.5);
  });

  it("an explicit councilMaxUsd setting still applies inside /ideal", () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "");
    userSettings.councilMaxUsd = 4;
    expect(runInIdealScope(() => resolveCouncilMaxUsd())).toBe(4);
    expect(resolveCouncilMaxUsd()).toBe(4);
  });

  it("the guard inside /ideal never trips on its own default", () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "");
    const stats: CouncilStats = { calls: 0, startMs: 0, phases: [] };
    const guard = runInIdealScope(() => createCouncilBudgetGuard(stats));
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 100_000_000, outputTokens: 0, cachedInputTokens: 0 });
    expect(guard.exceeded()).toBe(false);
  });
});

describe("createCouncilBudgetGuard", () => {
  const pay = (stats: CouncilStats, usd: number) =>
    addCouncilCallCost(stats, "debate", "m", { inputTokens: usd * 1_000_000, outputTokens: 0, cachedInputTokens: 0 });

  it("is not exceeded until spend PASSES the budget, and records nothing until a step is skipped", () => {
    const stats = freshStats();
    const guard = createCouncilBudgetGuard(stats, 2);
    pay(stats, 2);
    expect(guard.exceeded()).toBe(false);
    pay(stats, 0.5);
    expect(guard.exceeded()).toBe(true);
    expect(guard.stop()).toBeUndefined();
  });

  it("records the first-skip spend once and dedupes skipped steps", () => {
    const stats = freshStats();
    const guard = createCouncilBudgetGuard(stats, 1);
    pay(stats, 1.5);
    guard.skip("mid_research");
    pay(stats, 1);
    guard.skip("mid_research");
    guard.skip("round_extension");
    expect(guard.stop()).toEqual({ atUsd: 1.5, budgetUsd: 1, skipped: ["mid_research", "round_extension"] });
  });

  it("budgets one council on a stats object shared across councils (baseline = spend at creation)", () => {
    const stats = freshStats();
    pay(stats, 10);
    const guard = createCouncilBudgetGuard(stats, 2);
    expect(guard.exceeded()).toBe(false);
    pay(stats, 2.5);
    expect(guard.exceeded()).toBe(true);
  });

  it("0 disables the guard", () => {
    const stats = freshStats();
    const guard = createCouncilBudgetGuard(stats, 0);
    pay(stats, 100);
    expect(guard.exceeded()).toBe(false);
  });
});

describe("formatCouncilCostLine", () => {
  it("renders `Council cost: $X.XX (cache Y%)`", () => {
    const stats = freshStats();
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 410_000 });
    expect(formatCouncilCostLine(stats.cost)).toBe("Council cost: $0.63 (cache 41%)");
  });

  it("mentions the budget stop and what was skipped", () => {
    const stats = freshStats();
    addCouncilCallCost(stats, "debate", "m", { inputTokens: 3_000_000, outputTokens: 0, cachedInputTokens: 0 });
    const line = formatCouncilCostLine(stats.cost, { atUsd: 2.6, budgetUsd: 2.5, skipped: ["grounding_verify"] });
    expect(line).toContain("Council cost: $3.00 (cache 0%)");
    expect(line).toContain("budget $2.50 exceeded at $2.60");
    expect(line).toContain("skipped: grounding_verify");
  });

  it("is empty when nothing was billed", () => {
    expect(formatCouncilCostLine(undefined)).toBe("");
    expect(formatCouncilCostLine(snapshotCouncilCost(freshStats()))).toBe("");
  });
});

describe("appendCouncilCostLine", () => {
  it("adds the line after the result text, and leaves the text alone when there is no line", () => {
    expect(appendCouncilCostLine("Synthesis.", "Council cost: $0.10 (cache 0%)")).toBe(
      "Synthesis.\n\nCouncil cost: $0.10 (cache 0%)",
    );
    expect(appendCouncilCostLine("Synthesis.", "")).toBe("Synthesis.");
  });
});

// ── llm wiring ──────────────────────────────────────────────────────────────

const FORKABLE_BASH = { fork: () => ({ cleanup: async () => {} }) };

describe("createCouncilLLM bills every paid call into stats.cost", () => {
  let home: string;
  beforeEach(() => {
    vi.resetModules();
    home = mkdtempSync(join(tmpdir(), "council-cost-"));
    vi.stubEnv("MUONROI_CLI_HOME", home);
    vi.stubEnv("MUONROI_CACHE_AFFINITY", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function setup(sessionId: string | undefined) {
    vi.doMock("ai", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ai")>()),
      streamText: vi.fn().mockImplementation(() => ({
        fullStream: (async function* () {
          yield { type: "text-delta", text: "ok" };
          yield {
            type: "finish",
            finishReason: "stop",
            totalUsage: {
              inputTokens: 1_000_000,
              outputTokens: 100_000,
              inputTokenDetails: { cacheReadTokens: 500_000 },
            },
          };
        })(),
      })),
    }));
    vi.doMock("../../providers/runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../providers/runtime.js")>()),
      hasProviderFactory: () => true,
      detectProviderForModel: () => "openai",
      resolveModelRuntime: vi.fn((modelId: string) => ({
        model: {},
        modelId,
        modelInfo: { id: modelId, provider: "openai" },
        providerOptions: { openai: { store: false } },
      })),
    }));
    vi.doMock("../../storage/index.js", () => ({ logInteraction: vi.fn(), recordUsageEvent: vi.fn() }));
    vi.doMock("../../usage/cost-log.js", () => ({ appendCostLog: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("../../tools/registry.js", () => ({ createBuiltinTools: vi.fn().mockReturnValue({}) }));
    vi.doMock("../../mcp/runtime.js", () => ({
      buildMcpToolSet: vi
        .fn()
        .mockResolvedValue({ tools: {}, errors: [], close: vi.fn().mockResolvedValue(undefined) }),
    }));
    const { createCouncilLLM } = await import("../llm.js");
    const stats: CouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
    // biome-ignore lint/suspicious/noExplicitAny: minimal BashTool/mode stubs
    const llm = createCouncilLLM(FORKABLE_BASH as any, "agent" as any, sessionId, stats);
    return { llm, stats };
  }

  it("accumulates generate / debate / research with cache share, on a detached council (no session id)", async () => {
    const { llm, stats } = await setup(undefined);
    await llm.generate("model-a", "sys", "prompt");
    await llm.debate("model-a", "sys", "prompt");
    await llm.research("model-a", "topic", "");
    // Each call: (500k * 1 + 500k * 0.1 + 100k * 2) / 1 = 0.75 USD.
    expect(stats.cost?.usd).toBeCloseTo(2.25, 6);
    expect(stats.cost).toMatchObject({ inputTokens: 3_000_000, cachedInputTokens: 1_500_000, outputTokens: 300_000 });
    expect(Object.keys(stats.cost?.byPhase ?? {}).sort()).toEqual(["debate", "generate", "research"]);
    expect(llm.councilStats).toBe(stats);
  });
});
