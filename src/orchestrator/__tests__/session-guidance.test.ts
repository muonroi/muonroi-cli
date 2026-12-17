import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { ConversationState } from "../conversation-state.js";
import { refreshRecallNag, refreshSessionGuidance } from "../session-guidance.js";

function conversationOf(messages: ModelMessage[], seqs: Array<number | null>): ConversationState {
  const conversation = new ConversationState();
  conversation.restore(messages, seqs);
  return conversation;
}

const snapshot = (revision: string) => `[EE Session Guidance — avoid these patterns when using tools]\n${revision}`;

describe("current EE session guidance snapshot", () => {
  it("replaces overlapping recall nags with one current list and removes it when debt clears", () => {
    const old: ModelMessage = { role: "system", content: "↳ 1 earlier EE hint(s) still unrated. hint-a" };
    const current: ModelMessage = { role: "system", content: "↳ 2 earlier EE hint(s) still unrated. hint-a hint-b" };
    const user: ModelMessage = { role: "user", content: "Keep my message." };
    const conversation = conversationOf([old, user, current], [6, 7, 8]);
    refreshRecallNag(conversation, current.content);
    expect(conversation.view()).toEqual([user, current]);
    expect(conversation.seqs()).toEqual([7, 8]);
    refreshRecallNag(conversation);
    expect(conversation.view()).toEqual([user]);
    expect(conversation.seqs()).toEqual([7]);
  });
  it("keeps only the current revision and preserves unrelated history and row sequences", () => {
    const user: ModelMessage = { role: "user", content: "USER_GOAL" };
    const assistant: ModelMessage = { role: "assistant", content: "VERIFIED_PROGRESS" };
    const conversation = conversationOf([user, { role: "system", content: snapshot("rev1") }, assistant], [11, 12, 13]);
    refreshSessionGuidance(conversation, snapshot("rev2"));
    refreshSessionGuidance(conversation, snapshot("rev3"));
    expect(conversation.view()).toEqual([user, assistant, { role: "system", content: snapshot("rev3") }]);
    expect(conversation.seqs()).toEqual([11, 13, null]);
    expect(JSON.stringify(conversation.view())).not.toContain("rev1");
    expect(JSON.stringify(conversation.view())).not.toContain("rev2");
  });

  it("does not append an identical snapshot or overwrite its stored identity", () => {
    const guidance: ModelMessage = { role: "system", content: snapshot("rev1") };
    const conversation = conversationOf([guidance], [42]);
    refreshSessionGuidance(conversation, snapshot("rev1"));
    expect(conversation.view()).toEqual([guidance]);
    expect(conversation.view()[0]).toBe(guidance);
    expect(conversation.seqs()).toEqual([42]);
  });

  it("restores current guidance after compaction removed the earlier snapshot", () => {
    const conversation = conversationOf([{ role: "system", content: "[Context checkpoint summary] DONE" }], [7]);
    refreshSessionGuidance(conversation, snapshot("rev1"));
    expect(conversation.view()[1]!.content).toBe(snapshot("rev1"));
    expect(conversation.seqs()).toEqual([7, null]);
  });

  it("on resume retains only the latest stored snapshot until fresh guidance is available", () => {
    const old: ModelMessage = { role: "system", content: snapshot("old") };
    const latest: ModelMessage = { role: "system", content: snapshot("latest") };
    const user: ModelMessage = { role: "user", content: snapshot("USER_TEXT_IS_NOT_GUIDANCE") };
    const conversation = conversationOf([old, user, latest], [1, 2, 3]);
    refreshSessionGuidance(conversation);
    expect(conversation.view()).toEqual([user, latest]);
    expect(conversation.seqs()).toEqual([2, 3]);
  });

  it("is a no-op when no current or historical guidance exists", () => {
    const conversation = conversationOf([{ role: "user", content: "goal" }], [1]);
    refreshSessionGuidance(conversation);
    expect(conversation.view()).toHaveLength(1);
    expect(conversation.seqs()).toEqual([1]);
  });
});
