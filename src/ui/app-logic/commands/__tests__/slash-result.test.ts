import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ revert: vi.fn() }));
vi.mock("../../../../storage/index.js", () => ({
  appendCompaction: vi.fn(),
  getNextMessageSequence: vi.fn(() => 1),
  revertLatestCompaction: storage.revert,
}));

import type { ChatEntry } from "../../../../types/index.js";
import { stateCell } from "../../__tests__/fakes.js";
import { PASS } from "../../keys/pass.js";
import { applySlashResultSentinel, type SlashResultCtx } from "../slash-result.js";

function makeCtx(agentOver: Record<string, unknown> = {}) {
  const messages = stateCell<ChatEntry[]>([]);
  const agent = {
    getSessionId: vi.fn(() => "s1"),
    setMessages: vi.fn(),
    getChatEntries: vi.fn(() => []),
    carryDelegationLedgerAfterCompaction: vi.fn(async () => {}),
    pinLastUserMessage: vi.fn(() => 7),
    pinMessageBySeq: vi.fn(() => true),
    unpinMessageBySeq: vi.fn(() => false),
    getPinnedSeqs: vi.fn(() => [3, 7]),
    ...agentOver,
  };
  const ctx = { agent, model: "m", setCompactRun: vi.fn(), setMessages: messages.set } as unknown as SlashResultCtx;
  const last = () => messages.value.at(-1)?.content;
  return { ctx, agent, messages, last };
}

beforeEach(() => storage.revert.mockClear());

describe("slash-result sentinels", () => {
  it("resolves to PASS for a plain result", async () => {
    expect(await applySlashResultSentinel("just text", makeCtx().ctx)).toBe(PASS);
  });

  it("/pin: pins the last user message, a seq, unpins and lists", async () => {
    const f = makeCtx();
    await applySlashResultSentinel("__PIN_LAST__", f.ctx);
    expect(f.last()).toBe("Pinned user message (seq=7). It will survive compaction.");
    await applySlashResultSentinel("__PIN_SEQ__\n12", f.ctx);
    expect(f.agent.pinMessageBySeq).toHaveBeenCalledWith(12);
    expect(f.last()).toBe("Pinned message seq=12.");
    await applySlashResultSentinel("__UNPIN_SEQ__\n5", f.ctx);
    expect(f.last()).toBe("seq=5 was not pinned.");
    await applySlashResultSentinel("__PINS_LIST__", f.ctx);
    expect(f.last()).toBe("Pinned seqs: 3, 7");
  });

  it("/pin with nothing to pin and a non-numeric seq report it instead of pinning", async () => {
    const f = makeCtx({ pinLastUserMessage: vi.fn(() => null) });
    await applySlashResultSentinel("__PIN_LAST__", f.ctx);
    expect(f.last()).toBe("No user message to pin.");
    await applySlashResultSentinel("__PIN_SEQ__\nabc", f.ctx);
    expect(f.agent.pinMessageBySeq).not.toHaveBeenCalled();
  });

  it("/expand restores JSON history, reverting the compaction and re-carrying the ledger", async () => {
    const f = makeCtx();
    await applySlashResultSentinel('__EXPAND_JSON__\n[{"role":"user","content":"hi"}]\nRestored 1 message', f.ctx);
    expect(storage.revert).toHaveBeenCalledWith("s1");
    expect(f.agent.setMessages).toHaveBeenCalledWith([{ role: "user", content: "hi" }]);
    expect(f.agent.carryDelegationLedgerAfterCompaction).toHaveBeenCalledOnce();
    expect(f.last()).toBe("Restored 1 message");
  });

  it("/expand falls back to the plain-text context when the JSON is broken", async () => {
    const f = makeCtx();
    await applySlashResultSentinel("__EXPAND_JSON__\n{broken\nignored", f.ctx);
    expect(f.agent.setMessages).not.toHaveBeenCalled();
    expect(f.last()).toContain("Restored session context:");
    await applySlashResultSentinel("__EXPAND__\nheader\nbody text", f.ctx);
    expect(f.last()).toBe("Restored session context:\nbody text");
  });
});
