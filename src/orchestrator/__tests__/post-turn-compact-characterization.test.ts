/**
 * post-turn-compact-characterization.test.ts — pins the compaction paths no test
 * reached at b0d48e76, before they move into a CompactionRunner (Agent split
 * phase 2, cluster F):
 *
 * - postTurnCompact (orchestrator.ts:3742-3818, 13/21): already compacted this
 *   turn, feature disabled, under threshold (window floor bounded by the absolute
 *   floor), anti-thrash, over threshold (forced compactForContext through the
 *   Agent method, so a spy on it intercepts), and a failing compaction that is
 *   logged, not thrown. Every decision is appended to the decision log.
 * - restoreDelegationLedgerIfPending (3092): one-shot when pending, inert for a
 *   non-orchestrator or a background child; observed by its effect (the ledger
 *   message inserted into the conversation), not by spying the carry.
 */

import type { ModelMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../usage/decision-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../usage/decision-log.js")>();
  return { ...actual, appendDecisionLog: vi.fn(async () => undefined) };
});

import { appendDecisionLog } from "../../usage/decision-log.js";
import * as settings from "../../utils/settings.js";
import { estimateConversationTokens } from "../compaction.js";
import {
  createDelegationLedgerMessage,
  formatDelegationLedger,
  isDelegationLedgerMessage,
} from "../delegation-ledger.js";
import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

const SYSTEM = "You are a helpful assistant.";
const WINDOW = 100_000;

/** The only line naming where the post-compaction token count lives. */
const setLastCompactionTokensAfter = (a: AnyAgent, tokens: number | null) => {
  a.compaction._lastCompactionTokensAfter = tokens;
};

let agent: AnyAgent;

beforeEach(() => {
  agent = new Agent("sk-dummy", undefined, "deepseek-v4-pro", undefined, {
    persistSession: false,
    executionRole: "infrastructure",
  });
  vi.spyOn(settings, "isAutoCompactAfterTurnEnabled").mockReturnValue(true);
  vi.spyOn(settings, "getAutoCompactThresholdPct").mockReturnValue(0.4);
  vi.spyOn(settings, "getAutoCompactAbsoluteFloorTokens").mockReturnValue(0);
  vi.spyOn(settings, "getAutoCompactMinNewTokens").mockReturnValue(10_000);
  vi.mocked(appendDecisionLog).mockClear();
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A conversation of roughly `tokens` estimated tokens (calibrated against the real estimator). */
function fill(tokens: number): void {
  const build = (chars: number): ModelMessage[] => [{ role: "user", content: "x".repeat(chars) }];
  const probe = estimateConversationTokens(SYSTEM, build(tokens * 4));
  const messages = build(Math.round((tokens * 4 * tokens) / probe));
  const estimated = estimateConversationTokens(SYSTEM, messages);
  if (Math.abs(estimated - tokens) > tokens * 0.02) throw new Error(`fill(${tokens}) estimated ${estimated}`);
  agent.getConversationForTest().restore(messages, [1]);
}

function decisions(): Array<{ taken: boolean; reason: string; meta: Record<string, unknown> }> {
  return vi.mocked(appendDecisionLog).mock.calls.map((c) => c[0] as never);
}

const run = () => agent.postTurnCompact("deepseek", SYSTEM, WINDOW, new AbortController().signal);

describe("postTurnCompact", () => {
  it("skips once this turn already compacted", async () => {
    const compact = vi.spyOn(agent, "compactForContext").mockResolvedValue(true);
    fill(90_000);
    agent._compactedThisTurn = true;

    await run();

    expect(compact).not.toHaveBeenCalled();
    expect(decisions()).toMatchObject([
      { taken: false, reason: "already-compacted-this-turn", kind: "post-turn-compact" },
    ]);
  });

  it("skips when the after-turn feature is disabled", async () => {
    const compact = vi.spyOn(agent, "compactForContext").mockResolvedValue(true);
    vi.mocked(settings.isAutoCompactAfterTurnEnabled).mockReturnValue(false);
    fill(90_000);

    await run();

    expect(compact).not.toHaveBeenCalled();
    expect(decisions()[0]).toMatchObject({ taken: false, reason: "feature-disabled" });
  });

  it("skips under the window floor, and the absolute floor lowers that floor", async () => {
    const compact = vi.spyOn(agent, "compactForContext").mockResolvedValue(true);
    fill(30_000);

    await run();
    expect(compact).not.toHaveBeenCalled();
    expect(decisions()[0]!.reason).toMatch(/^under-threshold \(\d+ < 40000\)$/);
    expect(decisions()[0]!.meta).toMatchObject({ windowFloor: 40_000, absFloor: 0, minMeaningfulTokens: 40_000 });

    vi.mocked(settings.getAutoCompactAbsoluteFloorTokens).mockReturnValue(25_000);
    await run();
    expect(compact).toHaveBeenCalledTimes(1);
    expect(decisions()[1]).toMatchObject({ taken: true, meta: { windowFloor: 40_000, absFloor: 25_000 } });
  });

  it("skips when too few tokens are new since the last compaction (anti-thrash)", async () => {
    const compact = vi.spyOn(agent, "compactForContext").mockResolvedValue(true);
    fill(50_000);
    setLastCompactionTokensAfter(agent, 45_000);

    await run();

    expect(compact).not.toHaveBeenCalled();
    expect(decisions()[0]!.reason).toMatch(/^anti-thrash \(only \d+ new < 10000\)$/);
    expect(decisions()[0]!.meta).toMatchObject({ lastAfter: 45_000 });
  });

  it("over the threshold forces compactForContext through the Agent method with the compaction settings", async () => {
    const compact = vi.spyOn(agent, "compactForContext").mockResolvedValue(true);
    const compactionSettings = vi.spyOn(agent, "getCompactionSettings");
    fill(50_000);
    setLastCompactionTokensAfter(agent, 10_000);
    const signal = new AbortController().signal;

    await agent.postTurnCompact("deepseek", SYSTEM, WINDOW, signal);

    expect(decisions()[0]!.reason).toMatch(/^over-threshold \(\d+ >= 40000\)$/);
    expect(compactionSettings).toHaveBeenCalledWith(WINDOW);
    expect(compact).toHaveBeenCalledWith(
      "deepseek",
      SYSTEM,
      WINDOW,
      signal,
      compactionSettings.mock.results[0]!.value,
      true,
    );
  });

  it("a failing compaction is logged, not thrown", async () => {
    vi.spyOn(agent, "compactForContext").mockRejectedValue(new Error("summary 500"));
    fill(50_000);

    await expect(run()).resolves.toBeUndefined();
    expect(decisions()[0]!.taken).toBe(true);
  });
});

describe("restoreDelegationLedgerIfPending", () => {
  const RUNNING = {
    id: "steady-ivory-panda",
    agent: "general",
    description: "Wave 2",
    status: "running",
    startedAt: "2026-11-04T02:07:34.000Z",
    acknowledged: false,
  };

  function arm(role: string): void {
    agent.executionRole = role;
    agent.delegations = { ledgerSnapshot: vi.fn(async () => [RUNNING]) };
    agent._delegationLedgerRestorePending = true;
    agent.getConversationForTest().restore([{ role: "user", content: "hi" }], [1]);
  }

  const ledgers = () => (agent.getConversationForTest().view() as ModelMessage[]).filter(isDelegationLedgerMessage);

  it("inserts the live ledger once for a pending orchestrator, then is inert", async () => {
    arm("orchestrator");

    await agent.restoreDelegationLedgerIfPending();
    expect(agent._delegationLedgerRestorePending).toBe(false);
    expect(ledgers()).toHaveLength(1);
    expect(String(ledgers()[0]!.content)).toContain("jobId=steady-ivory-panda");

    agent.getConversationForTest().restore([{ role: "user", content: "hi" }], [1]);
    await agent.restoreDelegationLedgerIfPending();
    expect(ledgers()).toHaveLength(0);
  });

  it("clears the flag without touching the conversation for a non-orchestrator or a background child", async () => {
    arm("worker");
    // A stale ledger stays: the carry (which drops stale ledgers) does not run at all.
    const stale = createDelegationLedgerMessage(formatDelegationLedger([RUNNING] as never)!);
    agent.getConversationForTest().restore([stale, { role: "user", content: "hi" }], [null, 1]);
    await agent.restoreDelegationLedgerIfPending();
    expect(agent._delegationLedgerRestorePending).toBe(false);
    expect(ledgers()).toEqual([stale]);
    expect(agent.delegations.ledgerSnapshot).not.toHaveBeenCalled();

    arm("orchestrator");
    vi.stubEnv("MUONROI_BACKGROUND_CHILD", "1");
    await agent.restoreDelegationLedgerIfPending();
    expect(agent._delegationLedgerRestorePending).toBe(false);
    expect(ledgers()).toHaveLength(0);
  });
});
