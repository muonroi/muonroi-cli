import { beforeEach, describe, expect, it, vi } from "vitest";

const intercept = vi.hoisted(() => ({
  matches: [] as Array<{ principleUuid: string; collection: string }>,
  noiseFeedback: vi.fn(),
  clear: vi.fn(),
}));
const steer = vi.hoisted(() => ({ run: null as unknown, converge: vi.fn(() => true) }));

vi.mock("../../../../ee/intercept.js", () => ({
  getLastSurfacedMatches: () => intercept.matches,
  clearLastSurfacedMatches: intercept.clear,
  getDefaultEEClient: () => ({ noiseFeedback: intercept.noiseFeedback }),
}));
vi.mock("../../../../state/council-steer.js", () => ({
  getActiveCouncilRun: () => steer.run,
  requestCouncilConverge: steer.converge,
}));

import type { ChatEntry } from "../../../../types/index.js";
import { keyEvent, stateCell } from "../../__tests__/fakes.js";
import {
  type GlobalComboKeyCtx,
  handleCouncilViewKey,
  handleExperienceNoiseKey,
  handleRailToggleKey,
} from "../global-combos.js";
import { PASS } from "../pass.js";

function makeCtx(over: Partial<GlobalComboKeyCtx> = {}) {
  const messages = stateCell<ChatEntry[]>([]);
  const flags = {
    transcript: stateCell(false),
    todo: stateCell(false),
    matrix: stateCell(false),
    steer: stateCell(false),
    rail: stateCell(false),
  };
  const ctx = {
    councilMessagesRef: { current: [] },
    councilStatusesRef: { current: [] },
    councilSteerModeRef: { current: false },
    showMcpModalRef: { current: false },
    setMessages: messages.set,
    setCouncilTranscriptExpanded: flags.transcript.set,
    setCouncilTodoExpanded: flags.todo.set,
    setStanceMatrixOpen: flags.matrix.set,
    setCouncilSteerMode: flags.steer.set,
    setRailVisible: flags.rail.set,
    scrollToBottom: vi.fn(),
    toggleTurnExpanded: vi.fn(),
    ...over,
  } as unknown as GlobalComboKeyCtx;
  return { ctx, messages, flags };
}

const ctrl = (name: string) => keyEvent(name, { ctrl: true });

beforeEach(() => {
  intercept.matches = [];
  intercept.noiseFeedback.mockReset();
  intercept.clear.mockReset();
  steer.run = null;
  steer.converge.mockClear();
});

describe("Ctrl+G — mark surfaced experience hints as noise", () => {
  it("sends wrong_task feedback for every surfaced match, clears them and reports the count", () => {
    intercept.matches = [
      { principleUuid: "p1", collection: "c" },
      { principleUuid: "p2", collection: "c" },
    ];
    const { ctx, messages } = makeCtx();
    expect(handleExperienceNoiseKey(ctrl("g"), ctx)).toBeUndefined();
    expect(intercept.noiseFeedback).toHaveBeenCalledTimes(2);
    expect(intercept.noiseFeedback).toHaveBeenCalledWith({ pointId: "p1", collection: "c", reason: "wrong_task" });
    expect(intercept.clear).toHaveBeenCalledOnce();
    expect(messages.value).toHaveLength(1);
  });

  it("keeps going when one feedback call throws, and owns Ctrl+G even with nothing surfaced", () => {
    intercept.matches = [
      { principleUuid: "p1", collection: "c" },
      { principleUuid: "p2", collection: "c" },
    ];
    intercept.noiseFeedback.mockImplementationOnce(() => {
      throw new Error("down");
    });
    expect(handleExperienceNoiseKey(ctrl("g"), makeCtx().ctx)).toBeUndefined();
    expect(intercept.noiseFeedback).toHaveBeenCalledTimes(2);
    intercept.matches = [];
    expect(handleExperienceNoiseKey(ctrl("g"), makeCtx().ctx)).toBeUndefined();
    expect(handleExperienceNoiseKey(keyEvent("g"), makeCtx().ctx)).toBe(PASS);
  });
});

describe("council view combos", () => {
  it("Ctrl+O toggles the debate transcript, except while /mcp owns it (OAuth sign-in)", () => {
    const a = makeCtx();
    expect(handleCouncilViewKey(ctrl("o"), a.ctx)).toBeUndefined();
    expect(a.flags.transcript.value).toBe(true);
    const b = makeCtx({ showMcpModalRef: { current: true } } as Partial<GlobalComboKeyCtx>);
    expect(handleCouncilViewKey(ctrl("o"), b.ctx)).toBe(PASS);
  });

  it("Ctrl+E and Ctrl+T act only during a council, otherwise the key passes on", () => {
    const idle = makeCtx();
    expect(handleCouncilViewKey(ctrl("e"), idle.ctx)).toBe(PASS);
    expect(handleCouncilViewKey(ctrl("t"), idle.ctx)).toBe(PASS);
    const live = makeCtx({ councilStatusesRef: { current: [{}] } } as unknown as Partial<GlobalComboKeyCtx>);
    handleCouncilViewKey(ctrl("e"), live.ctx);
    handleCouncilViewKey(ctrl("t"), live.ctx);
    expect(live.flags.todo.value).toBe(true);
    expect(live.flags.matrix.value).toBe(true);
  });

  it("Ctrl+S arms steer mode and Ctrl+F requests convergence only while a debate listens", () => {
    const idle = makeCtx();
    expect(handleCouncilViewKey(ctrl("s"), idle.ctx)).toBe(PASS);
    expect(handleCouncilViewKey(ctrl("f"), idle.ctx)).toBe(PASS);
    steer.run = { id: "run" };
    const live = makeCtx();
    handleCouncilViewKey(ctrl("s"), live.ctx);
    expect(live.flags.steer.value).toBe(true);
    handleCouncilViewKey(ctrl("f"), live.ctx);
    expect(steer.converge).toHaveBeenCalledWith(steer.run);
    expect(live.messages.value).toHaveLength(1);
  });

  it("Escape leaves steer mode and marks the key handled for the interrupt listener", () => {
    const { ctx, flags } = makeCtx({ councilSteerModeRef: { current: true } } as Partial<GlobalComboKeyCtx>);
    flags.steer.set(true);
    const esc = keyEvent("escape");
    expect(handleCouncilViewKey(esc, ctx)).toBeUndefined();
    expect(flags.steer.value).toBe(false);
    expect(esc.preventDefault).toHaveBeenCalledOnce();
  });

  it("Ctrl+Enter falls through to the composer when there is no debate turn to expand", () => {
    const { ctx } = makeCtx();
    expect(handleCouncilViewKey(ctrl("return"), ctx)).toBe(PASS);
    const withTurn = makeCtx({
      councilMessagesRef: { current: [{ kind: "turn" }] },
    } as unknown as Partial<GlobalComboKeyCtx>);
    expect(handleCouncilViewKey(ctrl("return"), withTurn.ctx)).toBeUndefined();
    expect(withTurn.ctx.toggleTurnExpanded).toHaveBeenCalledWith(0);
  });

  it("Ctrl+B toggles the context rail", () => {
    const { ctx, flags } = makeCtx();
    handleRailToggleKey(ctrl("b"), ctx);
    expect(flags.rail.value).toBe(true);
  });
});
