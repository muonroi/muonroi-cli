// Task 4c — compaction resolved its model with no session at all, so the
// affinity headers (x-grok-conv-id / x-opencode-session) could never reach a
// compaction call. The caller now threads the prompt-cache session id through
// to resolveModelRuntime's `cacheSessionId` (affinity only; metering unchanged).

import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveCalls: Array<{ modelId: string; opts: Record<string, unknown> | undefined }> = [];

vi.mock("../../providers/streamed-generate.js", () => ({
  generateTextStreamed: vi.fn(async () => ({
    text: '{"shouldCompact":false,"reason":"n/a","actions":[]}',
    usage: { inputTokens: 1, outputTokens: 40 },
  })),
}));

vi.mock("../../providers/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../providers/runtime.js")>();
  return {
    ...actual,
    resolveModelRuntime: vi.fn((modelId: string, opts?: Record<string, unknown>) => {
      resolveCalls.push({ modelId, opts });
      return {
        modelId,
        model: { id: modelId },
        modelInfo: { id: modelId, provider: "xai", supportsMaxOutputTokens: true },
        providerOptions: undefined,
      };
    }),
    requireRuntimeProvider: vi.fn(() => "xai"),
  };
});

import { generateCompactionSummary, proposeCompaction } from "../compaction.js";

describe("compaction threads the prompt-cache session id", () => {
  beforeEach(() => {
    resolveCalls.length = 0;
  });

  it("proposer", async () => {
    await proposeCompaction("m", [{ role: "user", content: "hi" }], undefined, "session-4c");
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0].opts?.cacheSessionId).toBe("session-4c");
  });

  it("summary", async () => {
    await generateCompactionSummary(
      "m",
      {
        messagesToSummarize: [{ role: "user", content: "hi" }],
        turnPrefixMessages: [],
        isSplitTurn: false,
        previousSummary: undefined,
        settings: { reserveTokens: 4096 },
      } as unknown as Parameters<typeof generateCompactionSummary>[1],
      undefined,
      undefined,
      "session-4c",
    ).catch((err: unknown) => {
      // The canned text is not a usable summary; only the resolve opts matter here.
      console.error(`[compaction-cache-affinity.test] summary rejected: ${(err as Error)?.message}`);
    });
    expect(resolveCalls.length).toBeGreaterThan(0);
    for (const c of resolveCalls) expect(c.opts?.cacheSessionId).toBe("session-4c");
  });

  it("title", async () => {
    const { __testGenTitle } = await import("../orchestrator.js");
    await __testGenTitle("fix the login bug", "m", "session-4c");
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0].opts).toMatchObject({ stage: "title", cacheSessionId: "session-4c" });
  });
});
