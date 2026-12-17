/**
 * Seq ownership: an in-memory seq must name the row that holds THAT message.
 *
 *  - `persistMessageWriteAhead` reports an ignored INSERT (a row already sits at
 *    that seq) as `false`, so message-processor drops the seq and
 *    `appendCompletedTurn` inserts the user message with its reply instead of
 *    binding the user message to someone else's row.
 *  - After a failed write-ahead, a mid-turn steer is persisted BEFORE the user
 *    row (current, documented order: steer, user, reply).
 *  - `deps.setMessages` (vision strip/proxy) must not change the message count.
 *
 * Real Agent turns on real SQLite with a mocked model (conversation-alignment-harness.ts).
 */
import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { getDatabase } from "../../storage/db.js";
import { persistMessageWriteAhead } from "../../storage/transcript.js";
import { createHarness, expectAligned, internals, persistedRows } from "./conversation-alignment-harness.js";

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));

const WRITE_AHEAD_SQL = (sql: string) => /INSERT OR IGNORE INTO messages/.test(sql) && /'pending'/.test(sql);
const text = (m: ModelMessage) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));

/** Wraps `db.prepare` until `restore()`; `onWriteAhead` sees each write-ahead INSERT before it runs. */
function interceptWriteAhead(onWriteAhead: (args: unknown[]) => void): () => void {
  const db = getDatabase();
  const realPrepare = db.prepare.bind(db);
  (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    const statement = realPrepare(sql);
    if (!WRITE_AHEAD_SQL(sql)) return statement;
    return new Proxy(statement, {
      get(target, prop, receiver) {
        if (prop !== "run") return Reflect.get(target, prop, receiver);
        return (...args: unknown[]) => {
          onWriteAhead(args);
          return target.run(...(args as Parameters<typeof target.run>));
        };
      },
    });
  }) as typeof db.prepare;
  return () => {
    (db as { prepare: typeof db.prepare }).prepare = realPrepare;
  };
}

describe("persistMessageWriteAhead", () => {
  it("returns false when a row already holds that seq, and leaves that row untouched", async () => {
    const h = await createHarness({ streams: [textOnlyStream("UNUSED")] });
    try {
      const sessionId = h.agent.getSessionId()!;
      expect(persistMessageWriteAhead(sessionId, 1, "user", JSON.stringify({ role: "user", content: "FIRST" }))).toBe(
        true,
      );
      expect(persistMessageWriteAhead(sessionId, 1, "user", JSON.stringify({ role: "user", content: "SECOND" }))).toBe(
        false,
      );
      const rows = persistedRows(h.agent);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.message_json).toContain("FIRST");
    } finally {
      await h.dispose();
    }
  }, 60_000);

  it("a foreign row at the write-ahead seq: the user message is inserted with its reply, not bound to that row", async () => {
    const h = await createHarness({ streams: [textOnlyStream("ANSWER_ROW")] });
    let restore: (() => void) | undefined;
    try {
      const sessionId = h.agent.getSessionId()!;
      const foreign = JSON.stringify({ role: "system", content: "FOREIGN_ROW written by another writer" });
      let raced = 0;
      // Another writer takes the seq between getNextMessageSequence and the write-ahead INSERT.
      restore = interceptWriteAhead((args) => {
        if (raced++ > 0) return;
        getDatabase()
          .prepare(
            "INSERT INTO messages (session_id, seq, role, message_json, created_at, status) VALUES (?, ?, 'system', ?, ?, 'completed')",
          )
          .run(sessionId, args[1] as number, foreign, new Date().toISOString());
      });
      await h.run("QUESTION_ROW what is two plus two");
      restore();
      restore = undefined;

      expect(raced).toBe(1);
      const rows = persistedRows(h.agent);
      const summary = JSON.stringify(rows.map((r) => [r.seq, r.role, r.message_json.slice(0, 40)]));
      const foreignRow = rows.find((r) => r.message_json.includes("FOREIGN_ROW"));
      expect(foreignRow?.message_json, `the foreign row keeps its own content: ${summary}`).toBe(foreign);
      const userIdx = rows.findIndex((r) => r.role === "user" && r.message_json.includes("QUESTION_ROW"));
      const answerIdx = rows.findIndex((r) => r.role === "assistant" && r.message_json.includes("ANSWER_ROW"));
      expect(userIdx, `the user message has its own row: ${summary}`).toBeGreaterThanOrEqual(0);
      expect(answerIdx, `the reply directly follows the question: ${summary}`).toBe(userIdx + 1);

      // In memory the user message carries ITS row's seq, never the foreign one.
      const { messages, messageSeqs } = internals(h.agent);
      const memIdx = messages.findIndex((m) => m.role === "user" && text(m).includes("QUESTION_ROW"));
      expect(messageSeqs[memIdx]).toBe(rows[userIdx]!.seq);
      expect(messageSeqs).not.toContain(foreignRow!.seq);
    } finally {
      restore?.();
      await h.dispose();
    }
  }, 60_000);
});

describe("steer after a failed user write-ahead", () => {
  it("persists steer, user, reply in that order (documented current behaviour)", async () => {
    const h = await createHarness({
      streams: [
        toolCallStream({ toolCallId: "sw1", toolName: "read_file", input: { file_path: "fixture.txt" } }),
        textOnlyStream("STEER_ORDER_DONE"),
      ],
    });
    let restore: (() => void) | undefined;
    try {
      let failed = 0;
      restore = interceptWriteAhead(() => {
        if (failed++ === 0) throw new Error("SQLITE_BUSY: simulated write-ahead failure");
      });
      let sent = false;
      h.agent.setSteerDrain(() => {
        if (sent) return [];
        sent = true;
        return [{ text: "STEER_DURING_TURN" }];
      });
      await h.run("QUESTION_WITH_STEER read fixture.txt");
      restore();
      restore = undefined;

      expect(failed).toBe(1);
      const rows = persistedRows(h.agent);
      const at = (needle: string) => rows.findIndex((r) => r.message_json.includes(needle));
      const summary = JSON.stringify(rows.map((r) => [r.seq, r.role, r.message_json.slice(0, 40)]));
      expect(at("STEER_DURING_TURN"), summary).toBeGreaterThanOrEqual(0);
      // The steer row is written mid-turn; the user row only with the reply at the end.
      expect(at("STEER_DURING_TURN"), summary).toBeLessThan(at("QUESTION_WITH_STEER"));
      expect(at("QUESTION_WITH_STEER"), summary).toBeLessThan(at("STEER_ORDER_DONE"));
      // In memory the user message still comes first; every seq names its own row.
      const { messages } = internals(h.agent);
      const memAt = (needle: string) => messages.findIndex((m) => text(m).includes(needle));
      expect(memAt("QUESTION_WITH_STEER")).toBeLessThan(memAt("STEER_DURING_TURN"));
      expectAligned(h.agent);
    } finally {
      restore?.();
      await h.dispose();
    }
  }, 60_000);
});

describe("deps.setMessages", () => {
  type DepsHost = { _buildMessageProcessorDeps(): { setMessages(m: ModelMessage[]): void } };

  it("keeps each seq on its index when the rewrite keeps the count", async () => {
    const h = await createHarness({ streams: [textOnlyStream("UNUSED")], persistSession: false });
    try {
      const conversation = h.agent.getConversationForTest();
      conversation.restore(
        [
          { role: "user", content: "q" },
          { role: "assistant", content: "a" },
        ],
        [3, 4],
      );
      const rewritten: ModelMessage[] = [
        { role: "user", content: "q (rewritten)" },
        { role: "assistant", content: "a" },
      ];
      (h.agent as unknown as DepsHost)._buildMessageProcessorDeps().setMessages(rewritten);
      expect(conversation.view()).toEqual(rewritten);
      expect(conversation.seqs()).toEqual([3, 4]);
    } finally {
      await h.dispose();
    }
  }, 60_000);

  it("throws, naming both counts, when the rewrite changes the count (nulling seqs would break resume)", async () => {
    const h = await createHarness({ streams: [textOnlyStream("UNUSED")], persistSession: false });
    try {
      const conversation = h.agent.getConversationForTest();
      conversation.restore(
        [
          { role: "user", content: "q" },
          { role: "assistant", content: "a" },
        ],
        [3, 4],
      );
      const deps = (h.agent as unknown as DepsHost)._buildMessageProcessorDeps();
      expect(() => deps.setMessages([{ role: "user", content: "q" }])).toThrow(/1 messages.*expected 2/);
      expect(conversation.seqs(), "the conversation is left untouched").toEqual([3, 4]);
    } finally {
      await h.dispose();
    }
  }, 60_000);
});
