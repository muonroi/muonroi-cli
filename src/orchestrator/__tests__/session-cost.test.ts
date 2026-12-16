/**
 * Session cost survives resume. The status bar's run counter (`session_usd`)
 * restarts at 0 in every process; `session_total_usd` must carry the chain's
 * prior usage_events spend plus its detached-job spend (cost log rows tagged
 * parentSessionId), then grow with the run. Real SQLite + cost log in a temp home.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCouncilUsage } from "../../council/llm.js";
import { loadCatalog } from "../../models/registry.js";
import { __resetStatusBarStoreForTests, addRunSpend, statusBarStore } from "../../state/status-bar-store.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { SessionStore } from "../../storage/sessions.js";
import { appendCostLog } from "../../usage/cost-log.js";
import { logger } from "../../utils/logger.js";
import {
  ownsSessionCostFor,
  refreshDetachedSpend,
  registerSessionCostOwner,
  resetSessionCost,
  seedSessionCost,
} from "../session-cost.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "MUONROI_CLI_HOME"] as const;
const savedEnv: Record<string, string | undefined> = {};
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-session-cost-"));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.MUONROI_CLI_HOME = path.join(tmpHome, ".muonroi-cli");
  closeDatabase();
  getDatabase();
  __resetStatusBarStoreForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function usageRow(sessionId: string, costUsd: number, createdAt: string, inputTokens = 100): void {
  getDatabase()
    .prepare(
      `INSERT INTO usage_events (session_id, source, model, input_tokens, output_tokens, total_tokens, cost_micros, created_at)
       VALUES (?, 'message', 'fixture-model', ?, 10, ?, ?, ?)`,
    )
    .run(sessionId, inputTokens, inputTokens + 10, Math.round(costUsd * 1_000_000), createdAt);
}

function workerRow(parentSessionId: string, delegationId: string, usd: number, inputTokens: number): Promise<void> {
  return appendCostLog({
    ts: Date.now() - 1_000,
    provider: "fixture-worker-provider",
    model: "fixture-worker-model",
    estimatedUsd: usd,
    callsite: "orchestrator.task",
    actualInputTokens: inputTokens,
    cachedInputTokens: 0,
    actualOutputTokens: 10,
    parentSessionId,
    delegationId,
  } as never);
}

/** Root conversation + rotation child, each with prior spend; one foreign session. */
async function seedChain() {
  const store = new SessionStore(tmpHome);
  const root = store.createSession("fixture-model", "agent", tmpHome);
  const leaf = store.createSession("fixture-model", "agent", tmpHome);
  store.linkChild(leaf.id, root.id, "rotation");
  const other = store.createSession("fixture-model", "agent", tmpHome);
  const earlier = new Date(Date.now() - 10 * 60_000).toISOString();
  usageRow(root.id, 1.5, earlier, 101);
  usageRow(leaf.id, 0.25, earlier, 102);
  usageRow(other.id, 9, earlier, 103);
  await workerRow(root.id, "job-a", 0.4, 2001);
  await workerRow(leaf.id, "job-b", 0.1, 2002);
  await workerRow(other.id, "job-c", 5, 2003);
  return { root: root.id, leaf: leaf.id, other: other.id };
}

describe("seedSessionCost", () => {
  it("sums prior usage_events of the whole chain plus tagged detached-job spend, plus this run", async () => {
    const { leaf } = await seedChain();
    const openedAt = new Date().toISOString();
    // Spend this process already counted in the run counter: excluded from "prior".
    usageRow(leaf, 0.05, new Date(Date.now() + 1_000).toISOString(), 104);
    statusBarStore.setState({ session_usd: 0.05 });

    await seedSessionCost(leaf, openedAt);

    const s = statusBarStore.getState();
    expect(s.detached_usd).toBeCloseTo(0.5, 10);
    expect(s.session_total_usd).toBeCloseTo(1.5 + 0.25 + 0.5 + 0.05, 10);
    expect(s.session_usd).toBeCloseTo(0.05, 10);
  });

  it("a failure is logged with module, operation and message and leaves the total undefined", async () => {
    const warn = vi.spyOn(logger, "warn");
    await seedSessionCost("missing-session", new Date().toISOString());
    expect(statusBarStore.getState().session_total_usd).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "orchestrator",
      expect.stringContaining("session cost seed failed"),
      expect.objectContaining({ sessionId: "missing-session", error: expect.stringContaining("Session not found") }),
    );
  });

  it("a seed that resolves after the session changed is dropped", async () => {
    const { leaf } = await seedChain();
    const pending = seedSessionCost(leaf, new Date().toISOString());
    resetSessionCost();
    await pending;
    expect(statusBarStore.getState().session_total_usd).toBe(0);
    expect(statusBarStore.getState().detached_usd).toBe(0);
  });
});

describe("run spend increments", () => {
  it("adds the same per-turn cost to run and session totals", () => {
    statusBarStore.setState({ session_usd: 1, session_total_usd: 3 });
    statusBarStore.setState(addRunSpend(statusBarStore.getState(), 0.25, true));
    expect(statusBarStore.getState().session_usd).toBeCloseTo(1.25, 10);
    expect(statusBarStore.getState().session_total_usd).toBeCloseTo(3.25, 10);
  });

  it("leaves an unseeded session total undefined", () => {
    statusBarStore.setState(addRunSpend(statusBarStore.getState(), 0.25, true));
    expect(statusBarStore.getState().session_usd).toBeCloseTo(0.25, 10);
    expect(statusBarStore.getState().session_total_usd).toBeUndefined();
  });

  it("spend of a session the primary agent does not own grows the run only", () => {
    statusBarStore.setState({ session_usd: 1, session_total_usd: 3 });
    statusBarStore.setState(addRunSpend(statusBarStore.getState(), 0.25, false));
    expect(statusBarStore.getState().session_usd).toBeCloseTo(1.25, 10);
    expect(statusBarStore.getState().session_total_usd).toBe(3);
  });

  it("council spend counts toward the total only for the owner's current session", async () => {
    await loadCatalog();
    const store = new SessionStore(tmpHome);
    const owned = store.createSession("deepseek-v4-flash", "agent", tmpHome).id;
    const foreign = store.createSession("deepseek-v4-flash", "agent", tmpHome).id;
    let current = owned;
    const unregister = registerSessionCostOwner(() => current);
    try {
      expect(ownsSessionCostFor(owned)).toBe(true);
      expect(ownsSessionCostFor(foreign)).toBe(false);
      statusBarStore.setState({ session_usd: 0, session_total_usd: 3 });
      const usage = { inputTokens: 1_000_000, outputTokens: 1_000, cachedInputTokens: 0 };

      recordCouncilUsage(foreign, "deepseek-v4-flash", usage);
      const afterForeign = statusBarStore.getState();
      expect(afterForeign.session_usd).toBeGreaterThan(0);
      expect(afterForeign.session_total_usd).toBe(3);

      recordCouncilUsage(owned, "deepseek-v4-flash", usage);
      const afterOwned = statusBarStore.getState();
      expect(afterOwned.session_total_usd! - 3).toBeCloseTo(afterOwned.session_usd - afterForeign.session_usd, 10);

      // A rotation moves the owner to a new session id: the live getter follows it.
      current = foreign;
      expect(ownsSessionCostFor(foreign)).toBe(true);
    } finally {
      unregister();
    }
    expect(ownsSessionCostFor(owned)).toBe(false);
  });

  it("resetSessionCost starts a brand-new session at the run counter", () => {
    statusBarStore.setState({ session_usd: 0, session_total_usd: 7, detached_usd: 2 });
    resetSessionCost();
    expect(statusBarStore.getState().session_total_usd).toBe(0);
    expect(statusBarStore.getState().detached_usd).toBe(0);
  });
});

describe("refreshDetachedSpend", () => {
  it("adds detached-job spend that arrived during the run exactly once", async () => {
    const { leaf, root } = await seedChain();
    await seedSessionCost(leaf, new Date().toISOString());
    const before = statusBarStore.getState().session_total_usd!;

    await workerRow(root, "job-d", 0.3, 2004);
    await refreshDetachedSpend(leaf);
    await refreshDetachedSpend(leaf); // idempotent: recomputed, not accumulated
    expect(statusBarStore.getState().detached_usd).toBeCloseTo(0.8, 10);
    expect(statusBarStore.getState().session_total_usd).toBeCloseTo(before + 0.3, 10);
  });

  it("a failure is logged and leaves both values unchanged", async () => {
    statusBarStore.setState({ session_total_usd: 2, detached_usd: 1 });
    const warn = vi.spyOn(logger, "warn");
    await refreshDetachedSpend("missing-session");
    expect(statusBarStore.getState().session_total_usd).toBe(2);
    expect(statusBarStore.getState().detached_usd).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      "orchestrator",
      expect.stringContaining("detached spend refresh failed"),
      expect.objectContaining({ sessionId: "missing-session" }),
    );
  });
});
