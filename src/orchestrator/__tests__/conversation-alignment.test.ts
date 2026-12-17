/**
 * Characterization tests for the paths that keep `Agent.messages` and
 * `Agent.messageSeqs` aligned today. They must pass on the current code and
 * keep passing after the ConversationState refactor
 * (docs/superpowers/specs/2026-12-17-conversation-state-design.md).
 *
 * Every test drives real `processMessage` turns on real SQLite with a mocked
 * model (see conversation-alignment-harness.ts). Compaction lives in
 * conversation-alignment-compaction.test.ts and fork/rollback in
 * conversation-alignment-fork.test.ts because each needs its own module mocks.
 */
import type { ModelMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type StreamChunks, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { sessionRecallLedger } from "../../ee/recall-ledger.js";
import { Agent } from "../orchestrator.js";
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

const read = (id: string) =>
  toolCallStream({ toolCallId: id, toolName: "read_file", input: { file_path: "fixture.txt" } });
const stall = (ms: number) => [{ type: "stall", stallMs: ms }] as unknown as StreamChunks;
const text = (m: ModelMessage) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));

async function waitFor(cond: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`[conversation-alignment] timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterEach(() => {
  sessionRecallLedger.reset();
});

describe("abort-stub", () => {
  it("inserts [Interrupted] after the user message with a null seq; the next turn persists contiguously", async () => {
    const h = await createHarness({ streams: [stall(30_000), textOnlyStream("NEXT_ANSWER")] });
    try {
      const turn = h.run("first question that gets interrupted");
      // The agent's own model call (the one carrying tools) has started and is now
      // held open by the stall round; abort lands inside the stream.
      await waitFor(
        () => h.mock.model.doStreamCalls.some((c) => (c.tools?.length ?? 0) > 0),
        "the agent model call to start",
      );
      h.agent.abort();
      await turn;

      const { messages, messageSeqs } = internals(h.agent);
      const userIdx = messages.findIndex((m) => m.role === "user" && text(m).includes("first question"));
      expect(messages[userIdx + 1]).toEqual({ role: "assistant", content: "[Interrupted]" });
      expect(messageSeqs[userIdx + 1]).toBeNull();
      expectAligned(h.agent);

      await h.run("second question");
      expectAligned(h.agent);
      const rows = persistedRows(h.agent);
      const seqs = rows.map((r) => r.seq);
      expect(seqs, "persisted seqs must be contiguous").toEqual(seqs.map((_, i) => seqs[0]! + i));
      expect(rows.some((r) => r.message_json.includes("[Interrupted]"))).toBe(false);
      expect(rows.at(-1)!.message_json).toContain("NEXT_ANSWER");
    } finally {
      await h.dispose();
    }
  }, 60_000);
});

describe("steer-append", () => {
  function steerOnce(textValue: string): () => { text: string }[] {
    let sent = false;
    return () => {
      if (sent) return [];
      sent = true;
      return [{ text: textValue }];
    };
  }

  it("pushes the steer message to both arrays with its persisted seq", async () => {
    const h = await createHarness({ streams: [read("st1"), textOnlyStream("STEER_DONE")] });
    try {
      h.agent.setSteerDrain(steerOnce("STEER_MID_TURN"));
      await h.run("read fixture.txt");
      const { messages, messageSeqs } = internals(h.agent);
      const steerIdx = messages.findIndex((m) => text(m).includes("STEER_MID_TURN"));
      expect(steerIdx, "steer message must be in history").toBeGreaterThan(0);
      expect(messageSeqs[steerIdx]).toEqual(expect.any(Number));
      expectAligned(h.agent);
    } finally {
      await h.dispose();
    }
  }, 60_000);

  it("pushes null seqs when there is no session", async () => {
    // Not drivable through processMessage: a session-less turn throws before the
    // model call (tool-engine.ts:1313 reads `deps.session.id` with session null), and
    // production session-less Agents (detached workers) run runTaskRequest instead.
    // So call the real method on a session-less Agent.
    const h = await createHarness({ streams: [textOnlyStream("UNUSED")], persistSession: false });
    try {
      expect(h.agent.getSessionId()).toBeNull();
      const agent = h.agent as unknown as { appendMidTurnMessages(m: ModelMessage[]): void };
      const steer: ModelMessage[] = [
        { role: "user", content: "STEER_NO_SESSION_1" },
        { role: "user", content: "STEER_NO_SESSION_2" },
      ];
      agent.appendMidTurnMessages(steer);
      const { messages, messageSeqs } = internals(h.agent);
      expect(messages.slice(-2)).toEqual(steer);
      expect(messages.at(-1)).toBe(steer[1]);
      expect(messageSeqs.length).toBe(messages.length);
      expect(messageSeqs.slice(-2)).toEqual([null, null]);
      expectAligned(h.agent);
    } finally {
      await h.dispose();
    }
  }, 60_000);
});

describe("guidance-refresh", () => {
  it("replaces the guidance snapshot in place and keeps the arrays aligned", async () => {
    const h = await createHarness({ streams: [textOnlyStream("A1"), textOnlyStream("A2"), textOnlyStream("A3")] });
    try {
      const guidance = (h.agent as unknown as { _sessionEEGuidance: Map<string, unknown> })._sessionEEGuidance;
      await h.run("turn one");
      guidance.set("p1", { toolName: "bash", message: "GUIDANCE_ONE", why: "w", confidence: 0.9 });
      await h.run("turn two");
      const snapshots = () => internals(h.agent).messages.filter((m) => text(m).startsWith("[EE Session Guidance"));
      expect(snapshots()).toHaveLength(1);
      expect(text(snapshots()[0]!)).toContain("GUIDANCE_ONE");
      expectAligned(h.agent);

      guidance.set("p2", { toolName: "grep", message: "GUIDANCE_TWO", why: "w", confidence: 0.8 });
      await h.run("turn three");
      expect(snapshots()).toHaveLength(1);
      expect(text(snapshots()[0]!)).toContain("GUIDANCE_TWO");
      const { messages, messageSeqs } = internals(h.agent);
      expect(messageSeqs[messages.indexOf(snapshots()[0]!)]).toBeNull();
      expectAligned(h.agent);
    } finally {
      await h.dispose();
    }
  }, 60_000);
});

describe("recall-nag-refresh", () => {
  it("replaces the recall nag in place, drops it when nothing is pending, and keeps the arrays aligned", async () => {
    const h = await createHarness({
      streams: [textOnlyStream("R1"), textOnlyStream("R2"), textOnlyStream("R3"), textOnlyStream("R4")],
    });
    try {
      const nags = () =>
        internals(h.agent).messages.filter((m) => m.role === "system" && /^↳ \d+ earlier EE hint/u.test(text(m)));
      await h.run("turn one");
      sessionRecallLedger.record([{ id: "hint-one", collection: "fixture" }], "q");
      await h.run("turn two");
      expect(nags()).toHaveLength(1);
      expect(text(nags()[0]!)).toContain("hint-one");
      expectAligned(h.agent);

      sessionRecallLedger.record([{ id: "hint-two", collection: "fixture" }], "q");
      await h.run("turn three");
      expect(nags()).toHaveLength(1);
      expect(text(nags()[0]!)).toContain("hint-two");
      expectAligned(h.agent);

      await h.run("turn four");
      expect(nags()).toHaveLength(0);
      expectAligned(h.agent);
    } finally {
      await h.dispose();
    }
  }, 60_000);
});

describe("resume", () => {
  it("loadSessionChainTranscriptState gives aligned arrays to a resumed Agent", async () => {
    const h = await createHarness({ streams: [read("rs1"), textOnlyStream("FIRST"), textOnlyStream("SECOND")] });
    let resumed: Agent | undefined;
    try {
      await h.run("read fixture.txt");
      await h.run("and again");
      const sessionId = h.agent.getSessionId()!;
      const liveRows = persistedRows(h.agent).length;
      resumed = new Agent("fixture-key", undefined, h.modelId, 8, {
        persistSession: true,
        permissionMode: "yolo",
        session: sessionId,
      });
      expect(resumed.getSessionId()).toBe(sessionId);
      const { messages, messageSeqs } = internals(resumed);
      expect(messages.length).toBeGreaterThanOrEqual(liveRows);
      expect(messageSeqs.filter((s) => s !== null)).toHaveLength(liveRows);
      expectAligned(resumed);
    } finally {
      try {
        await resumed?.cleanup();
      } catch (err) {
        console.error(`[conversation-alignment] resumed agent cleanup failed: ${(err as Error)?.message}`);
      }
      await h.dispose();
    }
  }, 60_000);
});

describe("harness network backstop", () => {
  it("blocks fetch to any non-local host and hides real provider keys during a turn env", async () => {
    const h = await createHarness({ streams: [textOnlyStream("UNUSED")] });
    try {
      await expect(fetch("https://provider.invalid/v1/models")).rejects.toThrow(/blocked real network call/);
      for (const [name, value] of Object.entries(process.env)) {
        if (/_API_KEY$/.test(name) && !name.startsWith("MUONROI_CATALOG")) {
          expect(value, name).toBe("fixture-key-not-a-real-credential");
        }
      }
    } finally {
      await h.dispose();
    }
  }, 60_000);
});
