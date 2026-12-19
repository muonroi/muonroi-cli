/**
 * delegation-guards-characterization.test.ts — pins the three delegation guards
 * (orchestrator.ts:2609-2653 at b0d48e76, 18/32 statements) before they move into
 * delegation-guards.ts (Agent split phase 2, cluster H). They stay reachable as
 * Agent methods, so the tests call them there.
 *
 * - workerAuthFanoutRefusal: no model / unknown model -> null; a provider whose
 *   worker already failed auth -> the refusal; an unreadable registry -> null.
 * - parallelDelegationRefusal: refuses at the parallel limit, null below it and
 *   for an unreadable registry.
 * - delegationCapacityNote: a note once running + 1 reaches the provider's
 *   declared concurrency; null without one and for an unreadable registry.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getModelInfo, loadCatalog, MODELS } from "../../models/registry.js";
import {
  maxParallelBackgroundAgents,
  parallelLimitRefusal,
  providerCapacityNote,
} from "../../utils/background-jobs.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";
import { authFanoutRefusal } from "../worker-failure-recovery.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let modelId: string;
let provider: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
  provider = found.provider as string;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== modelId);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  vi.stubEnv("MUONROI_MAX_PARALLEL_DELEGATIONS", "");
  agent = new Agent("fixture-key", undefined, modelId, 1, {
    persistSession: false,
    executionRole: "orchestrator" as never,
  });
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const running = (id: string) => ({ id, status: "running" });
const authFailed = (id: string) => ({ id, status: "error", failureRecovery: { symptom: "auth-failure", provider } });

describe("workerAuthFanoutRefusal", () => {
  it("is null without a model id or for a model the catalog does not know", async () => {
    const list = vi.spyOn(agent.delegations, "list").mockResolvedValue([authFailed("j1")]);
    expect(await agent.workerAuthFanoutRefusal(undefined)).toBeNull();
    expect(await agent.workerAuthFanoutRefusal("no-such-model-fixture")).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it("refuses a provider whose worker already failed authentication", async () => {
    const runs = [running("j0"), authFailed("j1")];
    vi.spyOn(agent.delegations, "list").mockResolvedValue(runs);

    const refusal = await agent.workerAuthFanoutRefusal(modelId);

    expect(refusal).toBe(authFanoutRefusal(runs as never, provider));
    expect(refusal).toContain("jobId=j1");
  });

  it("is null when no worker failed auth, and fails open on an unreadable registry", async () => {
    vi.spyOn(agent.delegations, "list")
      .mockResolvedValueOnce([running("j0")])
      .mockRejectedValueOnce(new Error("registry locked"));

    expect(await agent.workerAuthFanoutRefusal(modelId)).toBeNull();
    expect(await agent.workerAuthFanoutRefusal(modelId)).toBeNull();
  });
});

describe("parallelDelegationRefusal", () => {
  it("refuses at the parallel limit and allows below it", async () => {
    vi.stubEnv("MUONROI_MAX_PARALLEL_DELEGATIONS", "2");
    expect(maxParallelBackgroundAgents(undefined)).toBe(2);
    const list = vi.spyOn(agent.delegations, "list");

    list.mockResolvedValueOnce([running("a"), { id: "b", status: "complete" }]);
    expect(await agent.parallelDelegationRefusal()).toBeNull();

    list.mockResolvedValueOnce([running("a"), running("b")]);
    expect(await agent.parallelDelegationRefusal()).toBe(parallelLimitRefusal(provider, 2, 2));
  });

  it("fails open on an unreadable registry, and is null for a model without a provider", async () => {
    vi.spyOn(agent.delegations, "list").mockRejectedValue(new Error("registry locked"));
    expect(await agent.parallelDelegationRefusal()).toBeNull();

    agent.modelId = "no-such-model-fixture";
    expect(await agent.parallelDelegationRefusal()).toBeNull();
  });
});

describe("delegationCapacityNote", () => {
  it("notes once running + 1 reaches the declared concurrency", async () => {
    vi.spyOn(settings, "loadUserSettings").mockReturnValue({
      rateLimitOverrides: { [provider]: { concurrency: 2, requests_per_minute: 60 } },
    } as never);
    const list = vi.spyOn(agent.delegations, "list");

    list.mockResolvedValueOnce([]);
    expect(await agent.delegationCapacityNote()).toBeNull();

    list.mockResolvedValueOnce([running("a")]);
    const note = await agent.delegationCapacityNote();
    expect(note).toBe(
      providerCapacityNote({ provider, concurrency: 2, requestsPerMinute: 60, agents: 2, ...rateLimitsRest() }),
    );
    expect(note).toContain("Capacity: 2 agents");
  });

  it("is null without a declared concurrency, and for an unreadable registry", async () => {
    vi.spyOn(settings, "loadUserSettings").mockReturnValue({
      rateLimitOverrides: { [provider]: { concurrency: 2 } },
    } as never);
    vi.spyOn(agent.delegations, "list").mockRejectedValue(new Error("registry locked"));
    expect(await agent.delegationCapacityNote()).toBeNull();

    agent.modelId = "no-such-model-fixture";
    expect(await agent.delegationCapacityNote()).toBeNull();
  });
});

/** The catalog's own rate limits for the fixture model, which the override layers over. */
function rateLimitsRest(): Record<string, unknown> {
  const { concurrency: _c, requestsPerMinute: _r, ...rest } = getModelInfo(modelId)?.rateLimits ?? {};
  return rest;
}
