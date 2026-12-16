// Task 4c — council requests on an Anthropic model carried NO cache_control
// breakpoint (system + prompt string, collectStreamText), so Anthropic never
// cached a council call — not even a research tool loop's own earlier steps.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching

import { describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
vi.mock("ai", async (original) => ({ ...(await original<typeof import("ai")>()), streamText: streamMock }));

import { getAnyTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { __testCollectStreamText as collectStreamText } from "../llm.js";

type Msg = { role: string; content: unknown; providerOptions?: unknown };

function emptyStream() {
  streamMock.mockReturnValueOnce({
    fullStream: (async function* () {
      yield { type: "text-delta", text: "ok" };
    })(),
  });
}

function hasBreakpoint(msg: Msg | undefined): boolean {
  if (!msg || !Array.isArray(msg.content)) return false;
  return (msg.content as Array<{ providerOptions?: { anthropic?: { cacheControl?: unknown } } }>).some(
    (p) => !!p.providerOptions?.anthropic?.cacheControl,
  );
}

describe("council collectStreamText — Anthropic breakpoints", () => {
  it("adds a breakpoint to the prompt and to every later step on an anthropic model", async () => {
    await loadCatalog();
    streamMock.mockReset();
    emptyStream();
    await collectStreamText({
      model: {} as never,
      modelId: getAnyTestModelForProvider("anthropic"),
      system: "system",
      prompt: "debate prompt",
      tools: { t: {} as never },
      prepareStep: () => ({}),
    });
    const args = streamMock.mock.calls[0][0] as {
      prompt?: string;
      messages?: Msg[];
      prepareStep: (o: { stepNumber: number; messages: Msg[] }) => Promise<{ messages?: Msg[] }>;
    };
    expect(args.prompt).toBeUndefined();
    expect(args.messages).toHaveLength(1);
    expect(args.messages?.[0].role).toBe("user");
    expect(hasBreakpoint(args.messages?.[0])).toBe(true);

    const step = await args.prepareStep({
      stepNumber: 1,
      messages: [
        { role: "user", content: "debate prompt" },
        { role: "assistant", content: [{ type: "text", text: "calling" }] },
      ],
    });
    expect(hasBreakpoint(step.messages?.at(-1))).toBe(true);
  });

  it("leaves a non-anthropic request byte-identical (prompt string, caller prepareStep result)", async () => {
    await loadCatalog();
    streamMock.mockReset();
    emptyStream();
    const callerStep = vi.fn(() => ({}));
    await collectStreamText({
      model: {} as never,
      modelId: getAnyTestModelForProvider("deepseek"),
      system: "system",
      prompt: "debate prompt",
      tools: { t: {} as never },
      prepareStep: callerStep,
    });
    const args = streamMock.mock.calls[0][0] as { prompt?: string; messages?: unknown; prepareStep: unknown };
    expect(args.prompt).toBe("debate prompt");
    expect(args.messages).toBeUndefined();
    expect(args.prepareStep).toBe(callerStep);
  });

  // A single-request call (generate, debate without tools) can never read its own
  // write: the next council call has a different prompt block. A breakpoint there
  // only adds the 1.25x cache-write premium.
  it("adds no breakpoint to a no-tools call on an anthropic model (single request)", async () => {
    await loadCatalog();
    streamMock.mockReset();
    emptyStream();
    await collectStreamText({
      model: {} as never,
      modelId: getAnyTestModelForProvider("anthropic"),
      system: "system",
      prompt: "generate prompt",
    });
    const args = streamMock.mock.calls[0][0] as { prompt?: string; messages?: unknown; prepareStep?: unknown };
    expect(args.prompt).toBe("generate prompt");
    expect(args.messages).toBeUndefined();
    expect(JSON.stringify(args)).not.toContain("cacheControl");
  });

  it("re-marks every step of a tools call even without a caller prepareStep", async () => {
    await loadCatalog();
    streamMock.mockReset();
    emptyStream();
    await collectStreamText({
      model: {} as never,
      modelId: getAnyTestModelForProvider("anthropic"),
      system: "system",
      prompt: "research prompt",
      tools: { t: {} as never },
    });
    const args = streamMock.mock.calls[0][0] as {
      messages?: Msg[];
      prepareStep?: (o: { stepNumber: number; messages: Msg[] }) => Promise<{ messages?: Msg[] }>;
    };
    expect(hasBreakpoint(args.messages?.[0])).toBe(true);
    expect(typeof args.prepareStep).toBe("function");
    const step = await args.prepareStep?.({
      stepNumber: 1,
      messages: [
        { role: "user", content: "research prompt" },
        { role: "assistant", content: [{ type: "text", text: "calling" }] },
      ],
    });
    expect(hasBreakpoint(step?.messages?.at(-1))).toBe(true);
  });
});
