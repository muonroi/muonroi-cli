import { beforeEach, expect, it, vi } from "vitest";
import { executeEventHooks, resetHookState } from "../index.js";

const probe = vi.hoisted(() => ({ intercept: vi.fn(), post: vi.fn(), log: vi.fn(), judge: vi.fn() }));
vi.mock("../../ee/intercept.js", () => ({ interceptWithDefaults: probe.intercept }));
vi.mock("../../ee/posttool.js", () => ({ posttool: probe.post }));
vi.mock("../../ee/judge.js", () => ({ judge: probe.judge }));
vi.mock("../../ee/scope.js", () => ({ buildScope: async () => ({}) }));
vi.mock("../../ee/session-trajectory.js", () => ({ fireTrajectoryEvent: vi.fn() }));
vi.mock("../../ee/prompt-stale.js", () => ({ reconcilePromptStale: vi.fn() }));
vi.mock("../../storage/interaction-log.js", () => ({ logInteraction: probe.log }));
const tool = { session_id: "sample", cwd: process.cwd(), tool_name: "Edit", tool_input: {} };
const pre = () => executeEventHooks({ ...tool, hook_event_name: "PreToolUse" }, tool.cwd);
const success = () => executeEventHooks({ ...tool, hook_event_name: "PostToolUse", tool_output: {} }, tool.cwd);
const judgments = () => probe.log.mock.calls.filter((row) => row[1] === "ee_judge").map((row) => row[2].data);
beforeEach(() => {
  resetHookState();
  vi.resetAllMocks();
  probe.intercept.mockResolvedValue({
    decision: "allow",
    matches: [{ principle_uuid: "one", confidence: 0.2, message: "check" }],
  });
  probe.judge.mockReturnValue("FOLLOWED");
});
it("logs a single warning outcome before posttool and consumes the warning", async () => {
  await pre();
  await success();
  await success();
  expect(judgments()).toEqual([
    expect.objectContaining({
      outcomeSuccess: true,
      agent_response_to_ee: "agent_complied",
      noise_analysis: { all_low_confidence: true, forced_feedback_on_noise: true },
    }),
  ]);
  expect(judgments()[0]).not.toHaveProperty("errorPreview");
  expect(probe.judge).toHaveBeenCalledBefore(probe.post);
  expect(probe.post).toHaveBeenCalledTimes(2);
});
it("preserves failure labels and bounds the preview", async () => {
  await pre();
  await executeEventHooks({ ...tool, hook_event_name: "PostToolUseFailure", error: "x".repeat(140) }, tool.cwd);
  expect(judgments()).toEqual([
    expect.objectContaining({
      phase: "post_tool_failure",
      outcomeSuccess: false,
      errorPreview: "x".repeat(120),
      agent_response_to_ee: "tool_failed_after_warning",
    }),
  ]);
});
it("keeps delivering outcomes when the evidence sink fails", async () => {
  await pre();
  probe.log.mockImplementationOnce(() => {
    throw new Error("sink closed");
  });
  const result = await success();
  expect(result.blocked).toBe(false);
  expect(probe.post).toHaveBeenCalledOnce();
});
