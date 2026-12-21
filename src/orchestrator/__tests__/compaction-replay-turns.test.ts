import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { createCompactionSummaryMessage, serializeConversation } from "../compaction.js";
import { prepareCompactionCut } from "../compaction-preparation.js";
import type { CompactionView } from "../compaction-view.js";
import { WORKING_CONTEXT_TAG, WorkingContext } from "../working-context.js";

function turn(id: string): ModelMessage[] {
  return [
    { role: "user", content: `Request ${id}` },
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "",
          providerOptions: { fixture: { itemId: id, reasoningEncryptedContent: `opaque-${id}` } },
        },
        { type: "tool-call", toolName: "read_file", toolCallId: id, input: { path: "memo" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "read_file",
          toolCallId: id,
          output: { type: "text", value: "shared payload ".repeat(60) },
        },
      ],
    },
    { role: "assistant", content: `Answer ${id}` },
  ];
}

function cut(history: ModelMessage[], protection = {}, keepToolIds: string[] = []) {
  const messages = [createCompactionSummaryMessage("Checkpoint marker"), ...history, ...turn("active")];
  const working = new WorkingContext("owner", "/fixture", messages);
  working.update({
    action: "update",
    expected_revision: 0,
    task_id: "work",
    goal: "Finish",
    keep_tool_ids: keepToolIds,
  });
  expect(working.active()).toBe(true);
  working.setProtection(protection);
  const workingReceipt: ModelMessage = {
    role: "system",
    content: `${WORKING_CONTEXT_TAG}\n${JSON.stringify(working.snapshot())}`,
  };
  const view = { conversation: { view: () => messages } } as unknown as CompactionView;
  const source = {
    exit: false as const,
    working,
    pruningEnabled: true,
    workingReceipt,
    sourceMessages: [workingReceipt, ...messages],
    isWorkingContextReceiptMessage: (m: ModelMessage) =>
      m.role === "system" && m.content.startsWith(WORKING_CONTEXT_TAG),
  };
  return prepareCompactionCut(view, source, [], "", { keepRecentTokens: 1, reserveTokens: 100 }, true)!;
}

describe("host compaction of completed replay turns", () => {
  it("keeps the same replay metadata during ordinary projection and across a partial cut", () => {
    const old = turn("old");
    const messages = [...old, ...turn("active")];
    const working = new WorkingContext("owner", "/fixture", messages);
    expect(working.retainedMessages(messages)).toEqual(new Set(messages));
    expect(working.retainedMessages(messages, new Set(old.slice(0, -1)))).toEqual(new Set(messages));
  });

  it("summarizes a whole historical chain, preserving the prior checkpoint and the split active turn", () => {
    const old = turn("old");
    const { preparation: p } = cut(old);
    expect(p.keptMessages).toEqual(turn("active"));
    expect(p.previousSummary).toContain("Checkpoint marker");
    expect(p.messagesToSummarize).toEqual(old);
    expect(p.turnPrefixMessages).toEqual([]);
    expect(serializeConversation(p.messagesToSummarize)).toContain("Answer old");
    expect(serializeConversation(p.messagesToSummarize)).not.toContain("opaque-old");
  });

  it("filters protected results before deduplication, even when two turns have identical output", () => {
    const pinned = turn("pinned");
    const old = turn("old");
    const { preparation: p } = cut([...pinned, ...old], { pinned: [pinned[0]] });
    expect(p.keptMessages).toEqual([...pinned, ...turn("active")]);
    expect(p.messagesToSummarize).toEqual(old);
  });

  it.each([
    "pending",
    "uncertain",
    "evidence",
    "media",
    "signature",
    "unknown-metadata",
    "unpaired",
    "cross-turn",
    "opaque-text",
  ])("retains a replay chain when it also carries %s", (kind) => {
    const old = turn("old");
    if (kind === "media") old[0] = { role: "user", content: [{ type: "image", image: "fixture" }] };
    if (kind === "signature")
      old.push({
        role: "assistant",
        content: [{ type: "reasoning", text: "", providerOptions: { fixture: { signature: "signed" } } }],
      });
    if (kind === "unpaired") old.splice(2, 1);
    if (kind === "unknown-metadata")
      old.push({
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: { fixture: { reasoningEncryptedContent: "chain", other: "protected" } },
          },
        ],
      });
    if (kind === "cross-turn") old.splice(2, 0, { role: "user", content: "follow up" });
    if (kind === "opaque-text")
      old.push({
        role: "assistant",
        content: [
          { type: "reasoning", text: "private", providerOptions: { fixture: { reasoningEncryptedContent: "chain" } } },
        ],
      });
    const protection = { pendingJobIds: kind === "pending" ? ["Request old"] : [], unavailable: kind === "uncertain" };
    const { preparation: p } = cut(old, protection, kind === "evidence" ? ["old"] : []);
    expect(p.keptMessages).toEqual([...old, ...turn("active")]);
    expect(p.messagesToSummarize).toEqual([]);
  });
});
