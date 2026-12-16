// Task 4c (cost-control): cache affinity on the worker (stream-runner) path.
//   - xai / opencode-go workers carry their affinity header derived from the
//     same key as openai.promptCacheKey (session id, else the host seed).
//   - anthropic workers carry a cache_control breakpoint on EVERY step,
//     including step 0 (the main loop already does; workers skipped step 0).

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  getAnyTestModelForProvider,
  getTestModels,
  getTestProviders,
  registerTestProviderFactories,
} from "../../__test-helpers__/catalog-fixtures.js";
import { installMockModel, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { loadCatalog } from "../../models/registry.js";
import { computePromptCacheKey } from "../../providers/runtime.js";
import type { BashTool } from "../../tools/bash";
import type { ToolResult } from "../../types/index";
import type { CrossTurnDedup } from "../cross-turn-dedup.js";
import type { ReadPathBudget } from "../read-path-budget.js";
import { StreamRunner, type StreamRunnerDeps } from "../stream-runner.js";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

afterEach(() => {
  delete process.env.MUONROI_CACHE_AFFINITY;
});

function makeBashStub(): BashTool {
  return {
    getCwd: () => process.cwd(),
    getSandboxMode: () => "off",
    getSandboxSettings: () => ({}),
    cleanup: async () => {},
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

type PromptMsg = {
  role: string;
  content: unknown;
  providerOptions?: { anthropic?: { cacheControl?: unknown } };
};

function carriesBreakpoint(msg: PromptMsg | undefined): boolean {
  if (!msg) return false;
  if (msg.providerOptions?.anthropic?.cacheControl) return true;
  if (!Array.isArray(msg.content)) return false;
  return (msg.content as Array<{ providerOptions?: PromptMsg["providerOptions"] }>).some(
    (part) => !!part.providerOptions?.anthropic?.cacheControl,
  );
}

async function runWorker(model: string, deps: Partial<StreamRunnerDeps>, twoSteps: boolean) {
  const handle = installMockModel({
    fixture: {
      stream: twoSteps
        ? [
            toolCallStream({
              toolCallId: "t1",
              toolName: "todo_write",
              input: { todos: [{ id: "a", subject: "Record progress", status: "completed" }] },
            }),
            textOnlyStream("done"),
          ]
        : [textOnlyStream("done")],
    },
  });
  const runner = new StreamRunner(makeDeps({ resolveModelForTask: () => model, ...deps }));
  const setup = await runner.setup({
    agent: "general",
    maxToolRounds: 2,
    description: "affinity fixture",
    prompt: "Inspect the assigned evidence and report",
  });
  if (setup.kind !== "prepared") throw new Error("expected prepared worker");
  try {
    await runner.runStream(setup.prepared);
    return handle.model.doStreamCalls;
  } finally {
    await setup.prepared.closeMcp?.();
    await setup.prepared.childBash.cleanup();
    handle.uninstall();
  }
}

describe("worker cache affinity headers", () => {
  it.each([
    ["xai", "x-grok-conv-id"],
    ["opencode-go", "x-opencode-session"],
  ])("%s worker request carries %s from the worker seed", async (provider, header) => {
    const calls = await runWorker(
      getAnyTestModelForProvider(provider),
      { getSessionId: () => undefined, getPromptCacheSessionId: () => "worker:p1:m1" },
      false,
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers?.[header]).toBe(computePromptCacheKey("worker:p1:m1"));
    }
  });

  it("in-process sub-agent falls back to the parent session id", async () => {
    const calls = await runWorker(getAnyTestModelForProvider("xai"), { getSessionId: () => "parent-session" }, false);
    expect(calls[0].headers?.["x-grok-conv-id"]).toBe(computePromptCacheKey("parent-session"));
  });
});

describe("worker anthropic cache_control breakpoints", () => {
  it("every step (including step 0) carries a breakpoint on its last message", async () => {
    const calls = await runWorker(getAnyTestModelForProvider("anthropic"), { getSessionId: () => "s" }, true);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const prompt = call.prompt as PromptMsg[];
      const last = [...prompt].reverse().find((m) => m.role !== "system");
      expect(carriesBreakpoint(last)).toBe(true);
    }
  });
});
