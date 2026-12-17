/**
 * Characterization: a sub-session fork whose seeding throws restores the parent
 * exactly (orchestrator.ts "Defect B" catch): same session, the same message
 * objects with the same seqs, and the turn then runs aligned in the parent.
 *
 * Real Agent + real SQLite; the router classifier is mocked to choose
 * SPAWN_SUB_SESSION, and `SessionStore.touchSession` throws once at the first call
 * made AFTER the fork seeded the child's conversation (it ends with the sub-session
 * overlay), so the catch has real state to roll back. A throw before the seed
 * (e.g. from linkChild) would pass even with the restore deleted.
 */
import { describe, expect, it, vi } from "vitest";
import { textOnlyStream } from "../../agent-harness/mock-model.js";
import { SessionStore } from "../../storage/sessions.js";
import { createHarness, expectAligned, internals, persistedRows } from "./conversation-alignment-harness.js";

const OVERLAY_PREFIX = "You are executing a sub-task delegated by the Main Session";
const isOverlay = (m: { role: string; content: unknown } | undefined) =>
  m?.role === "system" && typeof m.content === "string" && m.content.startsWith(OVERLAY_PREFIX);

const mockClassify = vi.fn();
vi.mock("../../pil/llm-classify.js", async (original) => ({
  ...(await original<typeof import("../../pil/llm-classify.js")>()),
  classifySubSessionAction: (...a: unknown[]) => mockClassify(...a),
  classifySubSessionRelatedness: async () => ({ related: true, confidence: 0.9, reason: "fixture" }),
}));
vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));

describe("fork-rollback", () => {
  it("restores the parent's session and conversation exactly when seeding the child throws", async () => {
    const h = await createHarness({
      streams: [textOnlyStream("PARENT_FIRST"), textOnlyStream("PARENT_SECOND")],
      // Sub-session routing is skipped for the orchestrator role and in mock mode
      // unless forced (orchestrator.ts processMessageCore routing block).
      agentOptions: { executionRole: "worker" },
      settings: { routerSubSessions: true },
      extraEnv: { MUONROI_FORCE_ROUTING_CLASSIFY: "1" },
    });
    try {
      mockClassify.mockResolvedValue({ action: "DIRECT_ANSWER", confidence: 0.9, reason: "fixture" });
      await h.run("first question");
      expectAligned(h.agent);

      const parentSession = h.agent.getSessionId();
      const messagesBefore = [...internals(h.agent).messages];
      const seqsBefore = [...internals(h.agent).messageSeqs];

      mockClassify.mockResolvedValue({ action: "SPAWN_SUB_SESSION", confidence: 0.9, reason: "fixture" });
      const realTouch = SessionStore.prototype.touchSession;
      let thrownWithSeed: {
        messages: ReadonlyArray<{ role: string; content: unknown }>;
        sessionId: string | null;
      } | null = null;
      const touch = vi.spyOn(SessionStore.prototype, "touchSession").mockImplementation(function (
        this: SessionStore,
        ...args: Parameters<SessionStore["touchSession"]>
      ) {
        const live = internals(h.agent);
        if (!thrownWithSeed && isOverlay(live.messages.at(-1))) {
          thrownWithSeed = { messages: live.messages, sessionId: h.agent.getSessionId() };
          throw new Error("simulated seed failure after the child seed was assigned");
        }
        return realTouch.apply(this, args);
      });
      await h.run("second question");
      touch.mockRestore();

      expect(thrownWithSeed, "the throw must happen after the fork seeded the child").not.toBeNull();
      const seeded = thrownWithSeed as unknown as {
        messages: ReadonlyArray<{ role: string; content: unknown }>;
        sessionId: string | null;
      };
      expect(seeded.sessionId, "the fork had switched to the child session").not.toBe(parentSession);
      expect(isOverlay(seeded.messages.at(-1)), "the child seed ends with the sub-session overlay").toBe(true);
      expect(h.agent.getSessionId()).toBe(parentSession);
      const { messages, messageSeqs } = internals(h.agent);
      expect(messages.some(isOverlay), "no seed message survives the rollback").toBe(false);
      messagesBefore.forEach((m, i) => {
        expect(messages[i], `index ${i} is the parent's own message object`).toBe(m);
      });
      expect(messageSeqs.slice(0, seqsBefore.length)).toEqual(seqsBefore);
      expect(persistedRows(h.agent).at(-1)!.message_json).toContain("PARENT_SECOND");
      expectAligned(h.agent);
    } finally {
      await h.dispose();
    }
  }, 60_000);
});
