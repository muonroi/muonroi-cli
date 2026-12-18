import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { loadUserSettings, saveUserSettings } from "../../../utils/settings.js";

// --- hermetic catalog: two official OpenAI-style rows, no routing.switch_provider_order ---
vi.mock("../../../models/catalog-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../models/catalog-client.js")>();
  const model = (id: string, provider: string, tier: string, inPrice: number, outPrice: number) => ({
    id,
    name: id,
    context_window: 400000,
    max_output_tokens: 0,
    input_price_per_million: inPrice,
    output_price_per_million: outPrice,
    reasoning: false,
    description: `official ${id}`,
    tier,
    provider,
  });
  return {
    ...actual,
    fetchCatalogDocument: async () => ({
      models: [model("gpt-5.4", "openai", "fast", 1, 2), model("gpt-5.4-pro", "openai", "premium", 5, 10)],
    }),
  };
});

// Official providers' credentials are not under test: only "openai" counts as configured.
vi.mock("../../keychain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../keychain.js")>();
  return { ...actual, getConfiguredProviders: async () => ["openai"] };
});
vi.mock("../../model-rejections.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../model-rejections.js")>();
  return { ...actual, currentAccountRejections: async () => [] };
});

// Captures what recordUsageEvent persists and answers the run-spend queries from `dbRows`.
const inserts: unknown[][] = [];
let usageModels: string[] = [];
vi.mock("../../../storage/db", () => {
  const makeDb = () => ({
    prepare: (sql: string) => ({
      run: (...args: unknown[]) => {
        if (/INSERT INTO usage_events/.test(sql)) inserts.push(args);
        return undefined;
      },
      get: () => (/FROM sessions/.test(sql) ? { n: 1 } : { micros: 0 }),
      all: () => (/DISTINCT model/.test(sql) ? usageModels.map((model) => ({ model })) : []),
    }),
    exec: () => undefined,
    pragma: () => undefined,
  });
  return { getDatabase: () => makeDb(), withTransaction: <T>(fn: (db: unknown) => T) => fn(makeDb()) };
});
vi.mock("../../../storage/transcript.js", () => ({ getSessionChain: (id: string) => [id] }));
vi.mock("../../../cli/cost-forensics.js", () => ({
  collectSessionSpend: () => ({ usageUsd: 1, worker: { usd: 0 } }),
}));

const { isCustomRow, hasUnknownPrice } = await import("../catalog.js");
const registry = await import("../../../models/registry.js");
const { recordUsageEvent } = await import("../../../storage/usage.js");
const { readRunSpendUsd } = await import("../../../product-loop/run-spend.js");
const { addRunSpend } = await import("../../../state/status-bar-store.js");
const { formatSpend } = await import("../../../ui/status-bar/usd-meter.js");
const { statusBarStore, __resetStatusBarStoreForTests } = await import("../../../state/status-bar-store.js");
const { seedSessionCost } = await import("../../../orchestrator/session-cost.js");
const { addCouncilCallCost, councilCostDelta, formatCouncilCostLine, snapshotCouncilCost } = await import(
  "../../../council/cost.js"
);
const { noticeFirstUnpricedSpend } = await import("../../../usage/unpriced-notice.js");
const { handleCouncilCost } = await import("../../../ui/slash/council-cost.js");
const policy = await import("../../../orchestrator/orchestration-policy.js");
const leader = await import("../../../council/leader.js");

const base = { protocol: "openai-chat", baseURL: "https://api.example.test/v1", apiKeyEnv: "KIMI_API_KEY" };
const CUSTOM = "kimi/kimi-k2";

describe("custom provider cost and selection", () => {
  let originalCustom: UserSettings["customProviders"];
  let originalRoles: UserSettings["roleModels"];
  let originalKey: string | undefined;

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = loadUserSettings();
    originalCustom = s.customProviders;
    originalRoles = s.roleModels;
    originalKey = process.env.KIMI_API_KEY;
    process.env.KIMI_API_KEY = ["fixture", "not", "secret"].join("-");
    saveUserSettings({
      customProviders: { kimi: { ...base, models: ["kimi-k2", "kimi-k2-mini"] } } as UserSettings["customProviders"],
    });
    await registry.loadCatalog();
    inserts.length = 0;
    usageModels = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) delete process.env.KIMI_API_KEY;
    else process.env.KIMI_API_KEY = originalKey;
    saveUserSettings({ customProviders: originalCustom, roleModels: originalRoles });
  });

  describe("custom rows are marked at build time", () => {
    it("flags custom rows, not official ones, and filters on the row", () => {
      expect(registry.getModelInfo(CUSTOM)?.custom).toBe(true);
      expect(registry.getModelInfo("gpt-5.4")?.custom).toBeUndefined();
      expect(isCustomRow(registry.getModelInfo(CUSTOM)!)).toBe(true);
    });

    it("keeps filtering from the catalog snapshot after settings change", () => {
      saveUserSettings({ customProviders: undefined });
      expect(registry.getTextModelsForProvider("kimi")).toEqual([]);
      expect(registry.getModelsForProvider("kimi").length).toBe(2);
    });
  });

  describe("custom ids / hasUnknownPrice", () => {
    it("recognises ids of configured custom providers only", () => {
      expect(registry.getModelInfo(CUSTOM)?.custom).toBe(true);
      expect(registry.getModelInfo("gpt-5.4")?.custom).toBeUndefined();
      expect(registry.getModelInfo("kimi")).toBeUndefined();
      expect(registry.getModelInfo("ghost/model")).toBeUndefined();
    });

    it("flags a catalog row without a price, never an unknown id or a priced row", () => {
      expect(hasUnknownPrice(registry.getModelInfo(CUSTOM))).toBe(true);
      expect(hasUnknownPrice(registry.getModelInfo("gpt-5.4"))).toBe(false);
      expect(hasUnknownPrice(undefined)).toBe(false);
    });
  });

  describe("unknown cost", () => {
    it("persists a finite cost for a custom model (never NaN) and the real cost for an official one", () => {
      recordUsageEvent("s1", "message", CUSTOM, { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 });
      recordUsageEvent("s1", "message", "gpt-5.4", { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 });
      const costOf = (row: unknown[]) => row[7] as number;
      expect(Number.isFinite(costOf(inserts[0]!))).toBe(true);
      expect(costOf(inserts[0]!)).toBe(0);
      expect(costOf(inserts[1]!)).toBe(Math.round(1000 * 1 + 500 * 2));
    });

    it("reports the run spend as unmeasurable when any call in the chain was unpriced", () => {
      usageModels = ["gpt-5.4", CUSTOM];
      const spend = readRunSpendUsd("s1");
      expect(spend.known).toBe(false);
      expect(spend.known === false && spend.reason).toMatch(/unpriced|no price/i);
    });

    it("keeps a known run spend when every call was priced", () => {
      usageModels = ["gpt-5.4"];
      expect(readRunSpendUsd("s1")).toMatchObject({ known: true, usd: 0 });
    });

    it("status bar shows `unknown` once any run call is unpriced, the known sum otherwise", () => {
      let s: { session_usd: number; session_total_usd?: number; spend_unknown?: boolean } = {
        session_usd: 0,
        session_total_usd: undefined,
      };
      s = { ...s, ...addRunSpend(s, 0.25, false, false) };
      expect(formatSpend("Run", s.session_usd, s.session_total_usd, s.spend_unknown)).toBe("Run $0.25");
      s = { ...s, ...addRunSpend(s, 0, false, true) };
      expect(formatSpend("Run", s.session_usd, s.session_total_usd, s.spend_unknown)).toBe("Run unknown");
      // Sticky: a later priced call cannot make the run look known again.
      s = { ...s, ...addRunSpend(s, 0.1, false, false) };
      expect(formatSpend("Run", s.session_usd, s.session_total_usd, s.spend_unknown)).toBe("Run unknown");
    });

    it("drops the session total from the text when the run is unknown (it would understate)", () => {
      expect(formatSpend("Run", 1, 5, true)).toBe("Run unknown");
    });
  });

  describe("resumed session total", () => {
    it("marks only the Session total unknown when earlier usage included an unpriced model", async () => {
      __resetStatusBarStoreForTests();
      usageModels = ["gpt-5.4", CUSTOM];
      await seedSessionCost("s1", new Date().toISOString());
      const s = statusBarStore.getState();
      expect(s.session_spend_unknown).toBe(true);
      expect(s.spend_unknown).toBeUndefined();
      expect(formatSpend("Run", s.session_usd, s.session_total_usd, s.spend_unknown, s.session_spend_unknown)).toBe(
        "Run $0.00 · Session unknown",
      );
    });

    it("keeps a known Session total when every earlier call was priced", async () => {
      __resetStatusBarStoreForTests();
      usageModels = ["gpt-5.4"];
      await seedSessionCost("s1", new Date().toISOString());
      const s = statusBarStore.getState();
      expect(s.session_spend_unknown).toBeUndefined();
      expect(s.session_total_usd).toBeCloseTo(1, 10);
    });
  });

  describe("council cost line", () => {
    const usage = { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0 };

    it("prints $ for a fully priced council and `unknown` once any call is unpriced", () => {
      const stats = {} as never;
      addCouncilCallCost(stats, "debate", "gpt-5.4", usage);
      expect(formatCouncilCostLine((stats as { cost?: never }).cost)).toMatch(/^Council cost: \$0\.00 \(cache 0%\)$/);
      addCouncilCallCost(stats, "debate", CUSTOM, usage);
      expect(formatCouncilCostLine((stats as { cost?: never }).cost)).toBe(
        "Council cost: unknown (unpriced model; cache 0%)",
      );
    });

    it("carries the flag through snapshot and delta, and only for the council that used the unpriced model", () => {
      const stats = {} as { cost?: import("../../../council/types.js").CouncilCost };
      addCouncilCallCost(stats as never, "debate", "gpt-5.4", usage);
      const before = snapshotCouncilCost(stats as never);
      addCouncilCallCost(stats as never, "debate", CUSTOM, usage);
      const delta = councilCostDelta(before, snapshotCouncilCost(stats as never));
      expect(delta.unpriced).toBe(true);
      expect(formatCouncilCostLine(delta)).toContain("unknown");
      // A later council on the same shared stats that is fully priced is not flagged.
      const mid = snapshotCouncilCost(stats as never);
      addCouncilCallCost(stats as never, "debate", "gpt-5.4", usage);
      const later = councilCostDelta(mid, snapshotCouncilCost(stats as never));
      expect(later.unpriced).toBeUndefined();
      expect(formatCouncilCostLine(later)).toContain("$");
    });
  });

  describe("/cost --council", () => {
    it("shows the council total as unknown, never $0, when a council model is unpriced", () => {
      usageModels = [CUSTOM, "gpt-5.4"];
      const out = handleCouncilCost("s-unpriced");
      expect(out).toContain(`Council spend · unknown (includes unpriced model: ${CUSTOM})`);
      expect(out).not.toMatch(/Council spend · \$/);
    });

    it("keeps the $ total when every council model is priced", () => {
      usageModels = ["gpt-5.4"];
      expect(handleCouncilCost("s-priced")).toMatch(/Council spend · \$0\.0000/);
    });
  });

  describe("unpriced spend notice", () => {
    let emitted: Array<Record<string, unknown>>;
    beforeEach(() => {
      emitted = [];
      (globalThis as Record<string, unknown>).__muonroiAgentRuntime = {
        emitEvent: (e: Record<string, unknown>) => emitted.push(e),
      };
    });
    afterEach(() => {
      delete (globalThis as Record<string, unknown>).__muonroiAgentRuntime;
    });

    it("fires exactly once per run, through the same flag both call sites update", () => {
      __resetStatusBarStoreForTests();
      const call = (unpriced: boolean, model: string) => {
        const prev = statusBarStore.getState();
        noticeFirstUnpricedSpend(prev.spend_unknown, unpriced, model);
        statusBarStore.setState(addRunSpend(prev, 0, false, unpriced));
      };
      call(false, "gpt-5.4");
      expect(emitted).toHaveLength(0);
      call(true, CUSTOM);
      call(true, CUSTOM);
      call(true, "kimi/kimi-k2-mini");
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({ kind: "toast", level: "warn" });
      expect(String(emitted[0]!.text)).toBe(
        `${CUSTOM} has no published price: spend caps and budgets do not count it.`,
      );
      // A new session resets the flag, so the next session is told again.
      __resetStatusBarStoreForTests();
      call(true, CUSTOM);
      expect(emitted).toHaveLength(2);
    });
  });

  describe("worker selection", () => {
    it("never lists a custom model as a worker, even when the session provider is the custom one", async () => {
      const inventory = await policy.workerModelInventory("kimi" as never, CUSTOM);
      const ids = inventory.map((row) => String(row.modelId));
      expect(inventory.some((row) => registry.getModelInfo(String(row.modelId))?.custom === true)).toBe(false);
      expect(ids).toContain("gpt-5.4");
    });

    it("refuses an explicit custom worker with a clear reason", async () => {
      await expect(
        policy.validateWorkerSelection(
          { modelId: CUSTOM, agent: "general", prompt: "x", description: "x", writeScope: ["src/"] } as never,
          "kimi" as never,
          "gpt-5.4-pro",
        ),
      ).rejects.toThrow(/custom/i);
    });

    it("hostWorkerModel keeps a custom orchestrator on its own model", async () => {
      await expect(policy.hostWorkerModel(CUSTOM)).resolves.toBe(CUSTOM);
    });

    it("selectOrchestratorModel on a custom provider does not throw and keeps declared order", () => {
      const rows = registry.getModelsForProvider("kimi");
      expect(rows.length).toBe(2);
      expect(rows.every((r) => r.inputPrice === undefined && r.outputPrice === undefined)).toBe(true);
      expect(policy.selectOrchestratorModel("kimi", rows, () => false).id).toBe(CUSTOM);
    });

    it("selectOrchestratorModel honours a preferred custom model", () => {
      expect(policy.selectOrchestratorModel("kimi", registry.MODELS, () => false, "kimi/kimi-k2-mini").id).toBe(
        "kimi/kimi-k2-mini",
      );
    });
  });

  describe("council pools", () => {
    it("candidate pool keeps the roster's custom model but never expands to other custom models", async () => {
      const pool = await leader.buildCouncilCandidatePool([
        { role: "implement", model: CUSTOM },
        { role: "verify", model: "gpt-5.4" },
      ]);
      const ids = pool.map((c) => c.model);
      expect(ids).toContain(CUSTOM);
      expect(ids).not.toContain("kimi/kimi-k2-mini");
      expect(ids).toContain("gpt-5.4-pro");
    });

    it("a user-pinned custom model with a resolvable key is kept", async () => {
      saveUserSettings({ roleModels: { implement: CUSTOM, verify: "gpt-5.4" } as UserSettings["roleModels"] });
      const picked = await leader.resolveParticipants("gpt-5.4", true);
      expect(picked.map((p) => p.model).sort()).toEqual([CUSTOM, "gpt-5.4"].sort());
    });

    it("a pinned custom model whose key is missing is dropped", async () => {
      delete process.env.KIMI_API_KEY;
      saveUserSettings({ roleModels: { implement: CUSTOM, verify: "gpt-5.4" } as UserSettings["roleModels"] });
      const picked = await leader.resolveParticipants("gpt-5.4", true);
      expect(picked.map((p) => p.model)).not.toContain(CUSTOM);
    });

    it("a custom session model fills every seat with itself, not with sibling custom models", async () => {
      saveUserSettings({ roleModels: {} as UserSettings["roleModels"] });
      const picked = await leader.resolveParticipants(CUSTOM, false);
      expect(picked.length).toBeGreaterThan(0);
      expect(new Set(picked.map((p) => p.model))).toEqual(new Set([CUSTOM]));
    });
  });

  describe("registry fallbacks", () => {
    it("derives the provider-order fallback from official rows only", () => {
      expect(registry.SWITCH_PROVIDER_ORDER).toContain("openai");
      expect(registry.SWITCH_PROVIDER_ORDER).not.toContain("kimi");
    });

    it("getTextModelsForProvider (the auto-selection accessor) hides custom rows; listing keeps them", () => {
      expect(registry.getTextModelsForProvider("kimi")).toEqual([]);
      expect(registry.getModelsForProvider("kimi").map((m) => m.id)).toContain(CUSTOM);
    });

    it("never defaults to a custom model, even when every official model is excluded", () => {
      expect(() => registry.getFirstCatalogModel((m) => m.provider === "kimi")).toThrow(/No text-capable/);
      expect(registry.getFirstCatalogModel().provider).toBe("openai");
    });
  });
});
