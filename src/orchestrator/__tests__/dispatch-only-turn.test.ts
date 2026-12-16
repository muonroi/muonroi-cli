import { describe, expect, it } from "vitest";
import { BACKGROUND_WAIT_GUIDANCE, formatDelegationStarted } from "../../utils/background-jobs.js";
import { buildDispatchStatusLine, dispatchOnlyStepJobs, isEndTurnAfterDispatchEnabled } from "../dispatch-only-turn.js";

// The exact receipt shape delegations.ts writes for a background launch.
const receipt = (id: string, agent = "explore") =>
  [
    formatDelegationStarted(id),
    `Agent: ${agent}`,
    "isolation=shared (no task file containment)",
    BACKGROUND_WAIT_GUIDANCE,
    `Use \`delegation_read("${id}")\` to retrieve the full result later.`,
  ].join("\n");

const call = (toolCallId: string, toolName: string) => ({ type: "tool-call", toolCallId, toolName });
const result = (toolCallId: string, toolName: string, output: unknown) => ({
  type: "tool-result",
  toolCallId,
  toolName,
  output,
});

describe("dispatchOnlyStepJobs", () => {
  it("returns the started jobs for a step of only background delegate/task launches", () => {
    const step = {
      toolCalls: [call("c1", "delegate"), call("c2", "task")],
      toolResults: [
        result("c1", "delegate", receipt("calm-teal-owl")),
        result("c2", "task", receipt("brisk-amber-fox", "general")),
      ],
      content: [],
    };
    expect(dispatchOnlyStepJobs(step)).toEqual([
      { id: "calm-teal-owl", agent: "explore" },
      { id: "brisk-amber-fox", agent: "general" },
    ]);
  });

  it("continues when the step also called a non-dispatch tool", () => {
    const step = {
      toolCalls: [call("c1", "delegate"), call("c2", "read_file")],
      toolResults: [result("c1", "delegate", receipt("calm-teal-owl")), result("c2", "read_file", "file text")],
    };
    expect(dispatchOnlyStepJobs(step)).toBeNull();
  });

  it("continues on ask_user, a tool error, a refusal or a foreground task result", () => {
    expect(
      dispatchOnlyStepJobs({
        toolCalls: [call("c1", "delegate"), call("c2", "ask_user")],
        toolResults: [result("c1", "delegate", receipt("calm-teal-owl")), result("c2", "ask_user", "yes")],
      }),
    ).toBeNull();
    expect(
      dispatchOnlyStepJobs({
        toolCalls: [call("c1", "delegate")],
        toolResults: [result("c1", "delegate", receipt("calm-teal-owl"))],
        content: [{ type: "tool-error" }],
      }),
    ).toBeNull();
    expect(
      dispatchOnlyStepJobs({
        toolCalls: [call("c1", "task")],
        toolResults: [result("c1", "task", { success: false, error: "worker_role_refused: ..." })],
      }),
    ).toBeNull();
    expect(
      dispatchOnlyStepJobs({
        toolCalls: [call("c1", "delegate")],
        toolResults: [result("c1", "delegate", "ERROR: parallel limit reached")],
      }),
    ).toBeNull();
    // A foreground task returns the worker's result, not a launch receipt.
    expect(
      dispatchOnlyStepJobs({
        toolCalls: [call("c1", "task")],
        toolResults: [result("c1", "task", `Worker result:\n${receipt("calm-teal-owl")}`)],
      }),
    ).toBeNull();
  });

  it("continues when a dispatch call has no result or the step has no tool calls", () => {
    expect(dispatchOnlyStepJobs({ toolCalls: [call("c1", "delegate")], toolResults: [] })).toBeNull();
    expect(dispatchOnlyStepJobs({ toolCalls: [], toolResults: [] })).toBeNull();
    expect(dispatchOnlyStepJobs(undefined)).toBeNull();
  });
});

describe("isEndTurnAfterDispatchEnabled", () => {
  it("is on by default and off with MUONROI_END_TURN_AFTER_DISPATCH=0", () => {
    expect(isEndTurnAfterDispatchEnabled({})).toBe(true);
    expect(isEndTurnAfterDispatchEnabled({ MUONROI_END_TURN_AFTER_DISPATCH: "1" })).toBe(true);
    expect(isEndTurnAfterDispatchEnabled({ MUONROI_END_TURN_AFTER_DISPATCH: "0" })).toBe(false);
    expect(isEndTurnAfterDispatchEnabled({ MUONROI_END_TURN_AFTER_DISPATCH: "off" })).toBe(false);
  });
});

describe("buildDispatchStatusLine", () => {
  it("names every started job from receipt data only and carries no digits", () => {
    const line = buildDispatchStatusLine(
      [
        { id: "calm-teal-owl", agent: "explore" },
        { id: "brisk-amber-fox", agent: null },
      ],
      false,
    );
    expect(line).toContain("`calm-teal-owl` (explore)");
    expect(line).toContain("`brisk-amber-fox`");
    // The final-answer grounding check flags unverified counts; the line has none.
    expect(line).not.toMatch(/\d/);
    expect(buildDispatchStatusLine([{ id: "calm-teal-owl", agent: "explore" }], true)).toContain("Đã chạy nền");
  });
});
