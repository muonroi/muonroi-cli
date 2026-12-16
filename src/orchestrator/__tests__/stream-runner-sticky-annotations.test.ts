// Task 4b — per-step annotations must be append-only on the worker loop.
//
// The convergence mirror / scope reminder are appended INTO the last tool
// result for one step. Without re-applying them, the next request re-sends
// that tool result bare and diverges from the previous request at that
// message, so the provider's prompt-cache boundary never matches again
// (measured: 67% worker cache-read vs 85-86% with annotations off).

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  getTestModels,
  getTestProviders,
  registerTestProviderFactories,
} from "../../__test-helpers__/catalog-fixtures.js";
import { installMockModel, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { loadCatalog } from "../../models/registry.js";
import type { BashTool } from "../../tools/bash";
import type { ToolResult } from "../../types/index";
import type { CrossTurnDedup } from "../cross-turn-dedup.js";
import type { ReadPathBudget } from "../read-path-budget.js";
import { StreamRunner, type StreamRunnerDeps } from "../stream-runner.js";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

const ORIGINAL_FLAG = process.env.MUONROI_STICKY_ANNOTATIONS;
afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.MUONROI_STICKY_ANNOTATIONS;
  else process.env.MUONROI_STICKY_ANNOTATIONS = ORIGINAL_FLAG;
});

function makeDeps(): StreamRunnerDeps {
  const testModels = getTestModels();
  const testProviders = getTestProviders();
  return {
    resolveModelForTask: () => testModels.fast,
    getModelId: () => testModels.fast,
    getProviderId: () => testProviders.default as "anthropic",
    getBash: () =>
      ({
        getCwd: () => process.cwd(),
        getSandboxMode: () => "off",
        getSandboxSettings: () => ({}),
      }) as unknown as BashTool,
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
  };
}

type PromptMsg = { role: string; content: unknown };

function toolIndex(prompt: ReadonlyArray<PromptMsg>, toolCallId: string): number {
  return prompt.findIndex(
    (m) =>
      m.role === "tool" &&
      Array.isArray(m.content) &&
      (m.content as Array<{ type?: string; toolCallId?: string }>).some(
        (p) => p.type === "tool-result" && p.toolCallId === toolCallId,
      ),
  );
}

async function runThreeSteps(): Promise<PromptMsg[][]> {
  const todo = (id: string) => ({
    todos: [{ id, subject: `Record progress ${id}`, status: "completed" }],
  });
  const handle = installMockModel({
    fixture: {
      stream: [
        toolCallStream({ toolCallId: "sticky-1", toolName: "todo_write", input: todo("one") }),
        toolCallStream({ toolCallId: "sticky-2", toolName: "todo_write", input: todo("two") }),
        textOnlyStream("Done; progress recorded."),
      ],
    },
  });
  const runner = new StreamRunner(makeDeps());
  const setup = await runner.setup({
    agent: "general",
    description: "Sticky annotation fixture",
    prompt: "Record progress twice, then report",
  });
  if (setup.kind !== "prepared") {
    handle.uninstall();
    throw new Error("Expected prepared fixture");
  }
  try {
    await runner.runStream(setup.prepared);
    return handle.model.doStreamCalls.map((c) => c.prompt as unknown as PromptMsg[]);
  } finally {
    await setup.prepared.closeMcp?.();
    await setup.prepared.childBash.cleanup();
    handle.uninstall();
  }
}

describe("StreamRunner prepareStep — sticky annotations (Task 4b)", () => {
  it("consecutive steps share a byte-identical prefix through the previously annotated tool message", async () => {
    delete process.env.MUONROI_STICKY_ANNOTATIONS;
    const prompts = await runThreeSteps();
    expect(prompts.length).toBeGreaterThanOrEqual(3);
    const step1 = prompts[1]!;
    const step2 = prompts[2]!;
    const cut = toolIndex(step1, "sticky-1");
    expect(cut).toBeGreaterThan(0);
    // Step 1's request annotated its tail tool result (the convergence mirror).
    expect(JSON.stringify(step1[cut])).toContain("mirror]");
    expect(JSON.stringify(step2.slice(0, cut + 1))).toBe(JSON.stringify(step1.slice(0, cut + 1)));
  });

  it("kill switch MUONROI_STICKY_ANNOTATIONS=0 drops the earlier annotation (legacy)", async () => {
    process.env.MUONROI_STICKY_ANNOTATIONS = "0";
    const prompts = await runThreeSteps();
    const step1 = prompts[1]!;
    const step2 = prompts[2]!;
    const cut = toolIndex(step1, "sticky-1");
    expect(JSON.stringify(step1[cut])).toContain("mirror]");
    expect(JSON.stringify(step2[toolIndex(step2, "sticky-1")])).not.toContain("mirror]");
  });
});
