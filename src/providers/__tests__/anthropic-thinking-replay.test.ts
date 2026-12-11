import { createAnthropic } from "@ai-sdk/anthropic";
import { generateText, type ModelMessage, streamText } from "ai";
import { describe, expect, it, vi } from "vitest";
import { getProviderCapabilities } from "../capabilities.js";
import { scrubImagePayloadsInMessages } from "../mcp-vision-bridge.js";
import { AnthropicStrategy } from "../strategies/anthropic.strategy.js";

const SIGNATURE = "A".repeat(4096);
const REDACTED_DATA = "B".repeat(4096);
const MOCK_KEY = "x".repeat(32);

async function send(messages: readonly ModelMessage[]) {
  let body: Record<string, any> | undefined;
  const provider = createAnthropic({
    apiKey: MOCK_KEY,
    fetch: async (_url, init) => {
      body = JSON.parse(init!.body as string);
      return Response.json({
        id: "msg_replay",
        type: "message",
        role: "assistant",
        model: body!.model,
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  await generateText({
    model: provider("claude-sonnet-5-5"),
    messages: [...messages],
    providerOptions: { anthropic: { thinking: { type: "adaptive" } } },
  });
  return body!;
}

describe("Anthropic thinking replay (session d78d41cab2b8)", () => {
  it("serializes a raw background completion notice as user content at the provider boundary", async () => {
    const fixture = "Background agent complete: offline-worker";
    const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.system).toEqual([expect.objectContaining({ type: "text", text: "leading contract" })]);
      expect(body.messages.at(-1).content).toEqual([
        expect.objectContaining({ type: "text", text: `[System note]\n${fixture}` }),
        expect.objectContaining({ type: "text", text: "Continue" }),
      ]);
      return Response.json({
        id: "msg_folded",
        type: "message",
        role: "assistant",
        model: "claude-fable-5-1",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const model = new AnthropicStrategy().createFactory({ apiKey: MOCK_KEY })("claude-fable-5-1");
      await expect(
        generateText({
          model,
          maxRetries: 0,
          messages: [
            { role: "system", content: "leading contract" },
            { role: "user", content: "First turn" },
            { role: "assistant", content: "Research dispatched" },
            { role: "system", content: fixture },
            { role: "user", content: "Continue" },
          ],
        }),
      ).resolves.toMatchObject({ text: "ok" });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([
    [
      "prefix mismatch",
      "messages.3.content.0: Invalid signature in thinking block. The block is bound to a different conversation.",
      2,
      true,
    ],
    [
      "ambiguous position",
      "messages.2.content.0: Invalid signature in thinking block. The block is bound to a different conversation.",
      2,
      true,
    ],
    ["bad signature", "messages.3.content.0: Invalid signature in thinking block.", 1, false],
    [
      "second rejection",
      "messages.3.content.0: Invalid signature in thinking block. The block is bound to a different conversation.",
      2,
      false,
    ],
  ] as const)("handles %s without sending an unchanged retry", async (name, message, requests, succeeds) => {
    const thinking = {
      type: "reasoning",
      text: "fixture reasoning",
      providerOptions: { anthropic: { signature: SIGNATURE } },
    } as const;
    const messages: ModelMessage[] = [
      { role: "user", content: "First turn" },
      { role: "assistant", content: [thinking, { type: "text", text: "Previous reply" }] },
      { role: "user", content: "Second turn" },
      {
        role: "assistant",
        content: [
          thinking,
          { type: "tool-call", toolCallId: "read1", toolName: "read_file", input: { path: "fixture" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read1",
            toolName: "read_file",
            output: { type: "text", value: "fixture" },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { ...thinking, providerOptions: { anthropic: { redactedData: REDACTED_DATA } } },
          { type: "text", text: "Another reply" },
        ],
      },
      { role: "user", content: "Continue" },
    ];
    const payloads: Array<{ messages: Array<{ role: string; content: Array<{ type: string }> }> }> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      payloads.push(JSON.parse(String(init.body)));
      if (payloads.length === 1 || name === "second rejection") {
        return Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 });
      }
      const response = {
        id: "msg_recovered",
        type: "message",
        role: "assistant",
        model: "claude-fable-5-1",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      };
      const events = [
        { type: "message_start", message: response },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "recovered" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      const model = new AnthropicStrategy().createFactory({ apiKey: MOCK_KEY })("claude-fable-5-1");
      const options = { model, messages, maxRetries: 0 };
      if (succeeds) await expect(streamText(options).text).resolves.toBe("recovered");
      else await expect(generateText(options)).rejects.toThrow(message);
      expect(payloads).toHaveLength(requests);
      if (requests === 2) {
        const [before, after] = payloads;
        expect(before!.messages.map((m) => m.content.map((part) => part.type))).toEqual([
          ["text"],
          ["thinking", "text"],
          ["text"],
          ["thinking", "tool_use"],
          ["tool_result"],
          ["redacted_thinking", "text"],
          ["text"],
        ]);
        expect(after).toEqual({
          ...before,
          messages: before!.messages.map((m, index) =>
            index === 3 || index === 5 || (index === 1 && name === "ambiguous position")
              ? { ...m, content: m.content.slice(1) }
              : m,
          ),
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves omitted thinking signatures and redacted data through image scrubbing and SDK serialization", async () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "", providerOptions: { anthropic: { signature: SIGNATURE } } },
          { type: "reasoning", text: "", providerOptions: { anthropic: { redactedData: REDACTED_DATA } } },
          { type: "text", text: "Previous answer" },
        ],
      },
      { role: "user", content: "Continue" },
    ];
    const scrubbed = scrubImagePayloadsInMessages(messages);
    const caps = getProviderCapabilities("anthropic");
    expect(caps.sanitizeHistory(scrubbed)).toBe(scrubbed);
    const body = await send(scrubbed);
    expect(body.messages[0].content).toEqual([
      { type: "thinking", thinking: "", signature: SIGNATURE },
      { type: "redacted_thinking", data: REDACTED_DATA },
      { type: "text", text: "Previous answer" },
    ]);
    expect(messages[0]).toEqual(scrubbed[0]);
  });

  it("protects opaque provider options and metadata even in a tool message", () => {
    const messages = [
      {
        role: "tool",
        content: [],
        providerOptions: { fixture: { signature: SIGNATURE } },
        providerMetadata: { fixture: { encryptedContent: REDACTED_DATA } },
      },
    ];
    expect(scrubImagePayloadsInMessages(messages)).toEqual(messages);
  });

  it("repairs stored image-placeholder signatures without dropping text or tool pairing", async () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: { anthropic: { signature: "[image data removed on resume]" } },
          },
          { type: "text", text: "Previous answer" },
        ],
      },
      { role: "user", content: "Read it" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "", providerOptions: { anthropic: { signature: SIGNATURE } } },
          { type: "tool-call", toolCallId: "read1", toolName: "read_file", input: { path: "file.ts" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read1",
            toolName: "read_file",
            output: { type: "text", value: "file contents" },
          },
        ],
      },
    ];
    const repaired = getProviderCapabilities("anthropic").sanitizeHistory(messages);
    const body = await send(repaired);
    expect(body.messages.flatMap((m: any) => m.content).some((p: any) => p.type === "thinking")).toBe(false);
    expect(body.messages[0].content[0].text).toBe("Previous answer");
    expect(body.messages[2].content[0]).toMatchObject({ type: "tool_use", id: "read1" });
    expect(body.messages[3].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "read1" });
    expect(messages[0].content).toHaveLength(2);
  });

  it("repairs corrupt redacted data and omits a now-empty assistant message", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: {
              anthropic: { redactedData: "[image data removed - see vision description below]" },
            },
          },
        ],
      },
      { role: "user", content: "Continue" },
    ];
    expect(getProviderCapabilities("anthropic").sanitizeHistory(messages)).toEqual([messages[1]]);
  });
});
