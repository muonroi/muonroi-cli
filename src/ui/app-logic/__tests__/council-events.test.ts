import { expect, it, vi } from "vitest";
import type { StreamChunk } from "../../../types/index.js";
import { createCouncilTurnHandlers } from "../turn/council-events.js";
const log = vi.hoisted(() => vi.fn());
vi.mock("../../../storage/index.js", () => ({ logUIInteraction: log }));
vi.mock("../../components/bubble-layout.js", () => ({ makePairKey: vi.fn() }));
vi.mock("../../components/council-phase-timeline.js", () => ({ upsertPhase: vi.fn() }));
vi.mock("../../components/council-status-list.js", () => ({ upsertStatus: vi.fn() }));
vi.mock("../../components/council-question-card.js", () => ({ initialCardState: vi.fn() }));
vi.mock("../../utils/format.js", () => ({ buildPreflightQuestion: vi.fn() }));

it.each(["current", "prior"])("withdrawal of a %s question only closes the matching card", (questionId) => {
  log.mockClear();
  const calls: string[] = [];
  const bindings = {
    agent: { getSessionId: () => "turn" },
    pendingCouncilQuestionRef: { current: { questionId: "current" } },
    setPendingCouncilQuestionSync: () => calls.push("question"),
    setCouncilCardStateSync: () => calls.push("card"),
    clearInterCardHeartbeat: () => calls.push("heartbeat"),
    applyLocalAssistantDelta: () => calls.push("delta"),
    agentRuntime: {
      emitEvent() {
        calls.push("event");
        throw new Error("event sink closed");
      },
    },
  };
  const handlers = createCouncilTurnHandlers(bindings as unknown as Parameters<typeof createCouncilTurnHandlers>[0]);
  handlers.council_question_withdrawn({
    type: "council_question_withdrawn",
    councilQuestionWithdrawn: { questionId, reason: "timeout", notice: "closed" },
  } as StreamChunk);
  expect(calls).toEqual(
    questionId === "current" ? ["question", "card", "heartbeat", "delta", "event"] : ["delta", "event"],
  );
  expect(log).toHaveBeenCalledWith("turn", expect.objectContaining({ subtype: "askcard_withdrawn" }));
});
it("supports every council event routed by the stream", () => {
  const handlers = createCouncilTurnHandlers({} as Parameters<typeof createCouncilTurnHandlers>[0]);
  expect(Object.keys(handlers)).toEqual([
    "council_question",
    "council_question_withdrawn",
    "council_preflight",
    "council_message",
    "council_info_card",
    "council_meta",
    "council_round",
    "council_status",
    "council_phase",
  ]);
});
