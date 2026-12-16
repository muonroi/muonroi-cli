// Task 3 (cost-control): detached workers run with persistSession:false, so the
// sub-agent path had no session id and therefore no openai.promptCacheKey.
// A host-supplied seed (MUONROI_WORKER_CACHE_SEED) stands in for the session id.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getTestModelForProvider,
  getTestModels,
  getTestProviders,
  registerTestProviderFactories,
} from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { computePromptCacheKey } from "../../providers/runtime.js";
import type { BashTool } from "../../tools/bash";
import type { ToolResult } from "../../types/index";
import type { CrossTurnDedup } from "../cross-turn-dedup.js";
import type { ReadPathBudget } from "../read-path-budget.js";
import { StreamRunner, type StreamRunnerDeps } from "../stream-runner.js";
import { resolveWorkerCacheSeedMode, workerPromptCacheSeed } from "../worker-cache-seed.js";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeBashStub(): BashTool {
  return {
    getCwd: () => process.cwd(),
    getSandboxMode: () => "off",
    getSandboxSettings: () => ({}),
  } as unknown as BashTool;
}

function makeDeps(overrides: Partial<StreamRunnerDeps> = {}): StreamRunnerDeps {
  const testModels = getTestModels();
  const testProviders = getTestProviders();
  return {
    resolveModelForTask: () => testModels.fast,
    getModelId: () => testModels.fast,
    getProviderId: () => testProviders.default as "anthropic",
    getBash: () => makeBashStub(),
    getMaxToolRounds: () => 50,
    getMaxTokens: () => 8192,
    isBatchApiEnabled: () => false,
    getCrossTurnDedup: () => null as CrossTurnDedup | null,
    getReadBudget: () => null as ReadPathBudget | null,
    recordUsage: () => {},
    setCurrentCallId: () => {},
    setLastProviderOptionsShape: () => {},
    getSessionId: () => undefined,
    runTaskRequestBatch: async (): Promise<ToolResult> => ({ success: false, output: "not exercised" }),
    ...overrides,
  };
}

type OpenaiOpts = { openai?: { promptCacheKey?: string } } | undefined;

async function setupKey(deps: Partial<StreamRunnerDeps>): Promise<OpenaiOpts> {
  const runner = new StreamRunner(makeDeps(deps));
  const outcome = await runner.setup({ agent: "explore", description: "scan", prompt: "find auth wiring" });
  expect(outcome.kind).toBe("prepared");
  if (outcome.kind !== "prepared") return undefined;
  return outcome.prepared.childProviderOptions as OpenaiOpts;
}

describe("StreamRunner — detached worker prompt-cache seed", () => {
  it("derives promptCacheKey from the seed when there is no session", async () => {
    const openaiModel = getTestModelForProvider("openai", "balanced");
    const opts = await setupKey({
      resolveModelForTask: () => openaiModel,
      getSessionId: () => undefined,
      getPromptCacheSessionId: () => "worker:p1:m1",
    });
    expect(opts?.openai?.promptCacheKey).toBe(computePromptCacheKey("worker:p1:m1"));
  });

  it("prefers getPromptCacheSessionId over getSessionId", async () => {
    const openaiModel = getTestModelForProvider("openai", "balanced");
    const opts = await setupKey({
      resolveModelForTask: () => openaiModel,
      getSessionId: () => "other-session",
      getPromptCacheSessionId: () => "real-session",
    });
    expect(opts?.openai?.promptCacheKey).toBe(computePromptCacheKey("real-session"));
  });

  it("falls back to getSessionId when the optional dep is absent", async () => {
    const openaiModel = getTestModelForProvider("openai", "balanced");
    const opts = await setupKey({ resolveModelForTask: () => openaiModel, getSessionId: () => "only-session" });
    expect(opts?.openai?.promptCacheKey).toBe(computePromptCacheKey("only-session"));
  });

  it("adds no key when seed and session are both absent (mode off)", async () => {
    const openaiModel = getTestModelForProvider("openai", "balanced");
    const opts = await setupKey({
      resolveModelForTask: () => openaiModel,
      getSessionId: () => undefined,
      getPromptCacheSessionId: () => undefined,
    });
    expect(opts?.openai?.promptCacheKey).toBeUndefined();
  });

  it("seed adds no openai key for a non-openai capability", async () => {
    expect(getTestProviders().all).toContain("anthropic");
    const anthropicModel = getTestModelForProvider("anthropic", "fast");
    const opts = await setupKey({
      resolveModelForTask: () => anthropicModel,
      getSessionId: () => undefined,
      getPromptCacheSessionId: () => "worker:p1:m1",
    });
    expect(opts?.openai).toBeUndefined();
  });
});

describe("worker cache seed modes", () => {
  it("defaults to parent-model and treats unknown values as default", () => {
    expect(resolveWorkerCacheSeedMode(undefined)).toBe("parent-model");
    expect(resolveWorkerCacheSeedMode("")).toBe("parent-model");
    expect(resolveWorkerCacheSeedMode("bogus")).toBe("parent-model");
    expect(resolveWorkerCacheSeedMode("delegation")).toBe("delegation");
    expect(resolveWorkerCacheSeedMode("off")).toBe("off");
    expect(resolveWorkerCacheSeedMode("parent-model")).toBe("parent-model");
  });

  it("builds the seed per mode", () => {
    const args = { parentSessionId: "p1", model: "m1", delegationId: "d1" };
    expect(workerPromptCacheSeed({ ...args, mode: "parent-model" })).toBe("worker:p1:m1");
    expect(workerPromptCacheSeed({ ...args, mode: "delegation" })).toBe("delegation:d1");
    expect(workerPromptCacheSeed({ ...args, mode: "off" })).toBeUndefined();
  });

  it("parent-model without a parent session yields no seed", () => {
    expect(workerPromptCacheSeed({ mode: "parent-model", model: "m1", delegationId: "d1" })).toBeUndefined();
  });

  it("two workers of one parent+model share a seed; a different model does not", () => {
    const a = workerPromptCacheSeed({ mode: "parent-model", parentSessionId: "p1", model: "m1", delegationId: "d1" });
    const b = workerPromptCacheSeed({ mode: "parent-model", parentSessionId: "p1", model: "m1", delegationId: "d2" });
    const c = workerPromptCacheSeed({ mode: "parent-model", parentSessionId: "p1", model: "m2", delegationId: "d3" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("Agent.getPromptCacheSessionId", () => {
  async function importAgent(sessionId?: string) {
    vi.resetModules();
    const { loadCatalog: load } = await import("../../models/registry.js");
    await load();
    vi.doMock("../../storage/index", () => ({
      appendCompaction: vi.fn(),
      appendMessages: vi.fn(() => []),
      appendSystemMessage: vi.fn(() => 0),
      buildChatEntries: vi.fn(() => []),
      getNextMessageSequence: vi.fn(() => 0),
      getSessionTotalTokens: vi.fn(() => 0),
      loadTranscript: vi.fn(() => []),
      loadSessionChainTranscriptState: vi.fn(() => ({ messages: [], seqs: [] })),
      loadTranscriptState: vi.fn(() => ({ messages: [], seqs: [] })),
      recordUsageEvent: vi.fn(),
      SessionStore: class {
        getWorkspace() {
          return null;
        }
        openSession() {
          return sessionId ? { id: sessionId, mode: "agent", title: "t" } : null;
        }
        createSession() {
          return null;
        }
        setModel() {}
        getRequiredSession() {
          return null;
        }
        setMode() {}
        touchSession() {}
      },
    }));
    return import("../orchestrator");
  }

  it("returns the seed when the agent has no session", async () => {
    const { Agent } = await importAgent();
    const agent = new Agent(undefined, undefined, undefined, undefined, {
      persistSession: false,
      promptCacheSeed: "worker:p1:m1",
    });
    expect(agent.getPromptCacheSessionId()).toBe("worker:p1:m1");
  });

  it("returns undefined with no session and no seed", async () => {
    const { Agent } = await importAgent();
    const agent = new Agent(undefined, undefined, undefined, undefined, { persistSession: false });
    expect(agent.getPromptCacheSessionId()).toBeUndefined();
  });

  it("session wins over seed", async () => {
    const { Agent } = await importAgent("real-session-1");
    const agent = new Agent(undefined, undefined, undefined, undefined, { promptCacheSeed: "worker:p1:m1" });
    expect(agent.getPromptCacheSessionId()).toBe("real-session-1");
  });
});
