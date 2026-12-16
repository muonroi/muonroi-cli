// R1 fix round 1 — collectStreamText sends a builder's marked system string as
// separate system messages (each one its own `developer` item on the OpenAI
// Responses wire), and on an Anthropic model puts a cache breakpoint at the END
// of the shared (first) system message on tool AND no-tool calls (review I1:
// no-tools council calls had no breakpoint at all).

import { beforeAll, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
vi.mock("ai", async (original) => ({ ...(await original<typeof import("ai")>()), streamText: streamMock }));

import { getAnyTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { joinCouncilSystem } from "../council-brief.js";
import { __testCollectStreamText as collectStreamText } from "../llm.js";

type SysMsg = { role: string; content: string; providerOptions?: { anthropic?: { cacheControl?: unknown } } };

function emptyStream() {
  streamMock.mockReturnValueOnce({
    fullStream: (async function* () {
      yield { type: "text-delta", text: "ok" };
    })(),
  });
}

beforeAll(async () => {
  await loadCatalog();
});

async function send(modelId: string, system: string, tools?: Record<string, never>) {
  streamMock.mockReset();
  emptyStream();
  await collectStreamText({
    model: {} as never,
    modelId,
    system,
    prompt: "user prompt",
    ...(tools ? { tools } : {}),
  });
  return streamMock.mock.calls[0][0] as { system: string | SysMsg[]; prompt?: string; messages?: unknown[] };
}

const SPLIT = joinCouncilSystem("SHARED BLOCK", "ROLE INSTRUCTIONS");

describe("collectStreamText — council system messages", () => {
  it("a marked system string goes out as two system messages, marker removed", async () => {
    const args = await send(getAnyTestModelForProvider("deepseek"), SPLIT);
    expect(Array.isArray(args.system)).toBe(true);
    const sys = args.system as SysMsg[];
    expect(sys.map((m) => m.role)).toEqual(["system", "system"]);
    expect(sys.map((m) => m.content)).toEqual(["SHARED BLOCK", "ROLE INSTRUCTIONS"]);
    expect(JSON.stringify(args)).not.toContain("council:system-boundary");
    expect(JSON.stringify(args)).not.toContain("cacheControl");
    expect(args.prompt).toBe("user prompt");
  });

  it("an unmarked system string is sent unchanged (research, legacy callers)", async () => {
    const args = await send(getAnyTestModelForProvider("deepseek"), "plain system");
    expect(args.system).toBe("plain system");
  });

  it("anthropic, no tools: breakpoint at the end of the shared system message only", async () => {
    const args = await send(getAnyTestModelForProvider("anthropic"), SPLIT);
    const sys = args.system as SysMsg[];
    expect(sys[0]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(sys[1]!.providerOptions).toBeUndefined();
    expect(args.prompt).toBe("user prompt");
  });

  it("anthropic, tools: shared-message breakpoint plus the existing last-message breakpoint", async () => {
    const args = await send(getAnyTestModelForProvider("anthropic"), SPLIT, { t: {} as never });
    const sys = args.system as SysMsg[];
    expect(sys[0]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(args.messages)).toContain("cacheControl");
  });

  it("anthropic, unmarked system: no system breakpoint (unchanged)", async () => {
    const args = await send(getAnyTestModelForProvider("anthropic"), "plain system");
    expect(args.system).toBe("plain system");
  });
});
