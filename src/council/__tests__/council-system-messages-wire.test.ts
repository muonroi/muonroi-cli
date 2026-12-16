// R1 fix rounds 1-2 — collectStreamText sends a builder's marked system string
// as separate system messages (each its own `developer` item on the OpenAI
// Responses wire) ONLY on a provider whose capability says it takes them
// (`separateSystemMessages`: OpenAI Responses/Codex, live-verified in probe 9;
// Anthropic, whose SDK turns consecutive system messages into system blocks).
// Every other provider — the createOpenAICompatible chat gateways the main loop
// deliberately sends ONE system string to — gets the parts joined back into a
// single string with no marker. On Anthropic a cache breakpoint sits at the end
// of the LAST SHARED message (the one before the per-call instructions) on tool
// AND no-tool calls (review I1).

import { beforeAll, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
vi.mock("ai", async (original) => ({ ...(await original<typeof import("ai")>()), streamText: streamMock }));

import { getAnyTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { getProviderCapabilities } from "../../providers/capabilities.js";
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

async function send(providerId: string, system: string, tools?: Record<string, never>) {
  streamMock.mockReset();
  emptyStream();
  await collectStreamText({
    model: {} as never,
    modelId: getAnyTestModelForProvider(providerId),
    providerId,
    system,
    prompt: "user prompt",
    ...(tools ? { tools } : {}),
  });
  return streamMock.mock.calls[0][0] as { system: string | SysMsg[]; prompt?: string; messages?: unknown[] };
}

const SPLIT = joinCouncilSystem("HEAD", "REST", "ROLE INSTRUCTIONS");

describe("ProviderCapabilities.separateSystemMessages", () => {
  it("true only for the providers verified to take several leading system messages", () => {
    expect(getProviderCapabilities("openai").separateSystemMessages()).toBe(true);
    expect(getProviderCapabilities("anthropic").separateSystemMessages()).toBe(true);
    for (const id of ["deepseek", "zai", "opencode-go", "xai", "stepfun", "ollama", "unknown-provider"]) {
      expect(getProviderCapabilities(id).separateSystemMessages(), id).toBe(false);
    }
  });
});

describe("collectStreamText — council system messages", () => {
  it("openai: a marked system string goes out as one system message per part, marker removed", async () => {
    const args = await send("openai", SPLIT);
    expect(Array.isArray(args.system)).toBe(true);
    const sys = args.system as SysMsg[];
    expect(sys.map((m) => m.role)).toEqual(["system", "system", "system"]);
    expect(sys.map((m) => m.content)).toEqual(["HEAD", "REST", "ROLE INSTRUCTIONS"]);
    expect(JSON.stringify(args)).not.toContain("council:system-boundary");
    expect(JSON.stringify(args)).not.toContain("cacheControl");
    expect(args.prompt).toBe("user prompt");
  });

  it("a chat gateway (deepseek) gets ONE system string: the parts joined, no marker", async () => {
    const args = await send("deepseek", SPLIT);
    expect(args.system).toBe("HEADRESTROLE INSTRUCTIONS");
  });

  it("an unmarked system string is sent unchanged (research, legacy callers)", async () => {
    expect((await send("openai", "plain system")).system).toBe("plain system");
    expect((await send("deepseek", "plain system")).system).toBe("plain system");
  });

  it("anthropic, no tools: breakpoint at the end of the last shared message only", async () => {
    const args = await send("anthropic", SPLIT);
    const sys = args.system as SysMsg[];
    expect(sys[0]!.providerOptions).toBeUndefined();
    expect(sys[1]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(sys[2]!.providerOptions).toBeUndefined();
    expect(args.prompt).toBe("user prompt");
  });

  it("anthropic, two parts (panel_select: head + instructions): breakpoint on the head", async () => {
    const sys = (await send("anthropic", joinCouncilSystem("HEAD", "SELECT"))).system as SysMsg[];
    expect(sys[0]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(sys[1]!.providerOptions).toBeUndefined();
  });

  it("anthropic, tools: shared-message breakpoint plus the existing last-message breakpoint", async () => {
    const args = await send("anthropic", SPLIT, { t: {} as never });
    const sys = args.system as SysMsg[];
    expect(sys[1]!.providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(args.messages)).toContain("cacheControl");
  });

  it("anthropic, unmarked system: no system breakpoint (unchanged)", async () => {
    expect((await send("anthropic", "plain system")).system).toBe("plain system");
  });
});
