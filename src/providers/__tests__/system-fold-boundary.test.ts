import type { ModelMessage } from "ai";
import { streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadCatalog } from "../../models/registry.js";
import { withTransientProviderRetry } from "../../orchestrator/worker-stream-recovery.js";
import { resolveModelRuntime } from "../runtime.js";

type Prompt = Array<{ role: string; content: unknown }>;
const g = globalThis as { __muonroiMockModel?: unknown };

function installSpy() {
  const seen: Prompt[] = [];
  const mock = new MockLanguageModelV3({
    doStream: async (options) => {
      seen.push(options.prompt as unknown as Prompt);
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "text-start", id: "t" });
            c.enqueue({ type: "text-delta", id: "t", delta: "ok" });
            c.enqueue({ type: "text-end", id: "t" });
            c.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            c.close();
          },
        }),
      };
    },
  });
  g.__muonroiMockModel = mock;
  return seen;
}

const text = (t: string) => [{ type: "text" as const, text: t }];
const midConversation: Prompt = [
  { role: "system", content: "lead" },
  { role: "user", content: text("u1") },
  { role: "assistant", content: text("a1") },
  { role: "system", content: "late reminder" },
  { role: "user", content: text("u2") },
];
const systemIndexes = (p: Prompt) => p.flatMap((m, i) => (m.role === "system" ? [i] : []));

beforeAll(async () => {
  await loadCatalog();
});
afterEach(() => {
  delete g.__muonroiMockModel;
});

describe("provider-boundary system-message fold (W0.2)", () => {
  it("A1: resolveModelRuntime model folds [sys,user,asst,sys,user] to ONE leading system", async () => {
    const seen = installSpy();
    const rt = resolveModelRuntime("deepseek-v4-flash");
    // biome-ignore lint/suspicious/noExplicitAny: mock model handle
    await (rt.model as any).doStream({ prompt: midConversation });
    expect(seen).toHaveLength(1);
    expect(systemIndexes(seen[0]!)).toEqual([0]);
    expect(JSON.stringify(seen[0])).toContain("late reminder");
  });

  it("A2/W0 repro: sub-agent step-0 streamText (retry-wrapped child model, raw messages) sends one system message", async () => {
    // Baseline 5cc6bfd: runtime.model had no fold, so streamText(system + messages containing a
    // mid-conversation system message) reached doStream with TWO system messages.
    const seen = installSpy();
    const rt = resolveModelRuntime("deepseek-v4-flash");
    const childModel = withTransientProviderRetry(rt.model, { label: rt.modelId });
    const messages: ModelMessage[] = [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "system", content: "late reminder" },
      { role: "user", content: "u2" },
    ];
    const r = streamText({ model: childModel, system: "child system", messages, maxRetries: 0 });
    for await (const _ of r.fullStream) {
      /* drain */
    }
    expect(seen).toHaveLength(1);
    expect(systemIndexes(seen[0]!)).toEqual([0]);
    expect(JSON.stringify(seen[0])).toContain("late reminder");
  });
});
