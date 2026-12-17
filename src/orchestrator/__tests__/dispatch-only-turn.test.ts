import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import { BACKGROUND_WAIT_GUIDANCE, formatDelegationStarted } from "../../utils/background-jobs.js";
import {
  buildDispatchStatusLine,
  dispatchOnlyStepJobs,
  explicitEndTurnDispatch,
  isEndTurnAfterDispatchEnabled,
} from "../dispatch-only-turn.js";
import { ORCHESTRATOR_CONTRACT } from "../orchestration-policy.js";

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
  it("is on by default; 0/false/off/no disable it, 1/true/on/yes keep it on", () => {
    expect(isEndTurnAfterDispatchEnabled({})).toBe(true);
    for (const v of ["1", "true", "on", "yes", "TRUE"])
      expect(isEndTurnAfterDispatchEnabled({ MUONROI_END_TURN_AFTER_DISPATCH: v })).toBe(true);
    for (const v of ["0", "false", "off", "no", " Off "])
      expect(isEndTurnAfterDispatchEnabled({ MUONROI_END_TURN_AFTER_DISPATCH: v })).toBe(false);
  });
});

// R30: the host cannot infer "finished" from a dispatch-only step — on the real
// DB 38/53 such steps were followed by more tool work in the same turn. It ends
// the turn only when the model said so with endTurn:true on a dispatch.
describe("explicitEndTurnDispatch", () => {
  const withInput = (toolCallId: string, toolName: string, input: Record<string, unknown>) => ({
    ...call(toolCallId, toolName),
    input,
  });
  it("returns jobs and the step's own text when a dispatch-only step carries endTurn:true", () => {
    const step = {
      text: "Started the repo survey; I will report when it lands.",
      toolCalls: [withInput("c1", "delegate", { agent: "explore", endTurn: true })],
      toolResults: [result("c1", "delegate", receipt("calm-teal-owl"))],
    };
    expect(explicitEndTurnDispatch(step)).toEqual({
      jobs: [{ id: "calm-teal-owl", agent: "explore" }],
      text: "Started the repo survey; I will report when it lands.",
    });
  });
  it("is null without endTurn:true (the model keeps the next step)", () => {
    for (const input of [
      { agent: "explore" },
      { agent: "explore", endTurn: false },
      { agent: "explore", endTurn: "true" },
    ])
      expect(
        explicitEndTurnDispatch({
          toolCalls: [withInput("c1", "delegate", input)],
          toolResults: [result("c1", "delegate", receipt("calm-teal-owl"))],
        }),
      ).toBeNull();
  });
  it("is null with endTurn:true when the step also ran a non-dispatch tool or a dispatch was refused", () => {
    expect(
      explicitEndTurnDispatch({
        toolCalls: [withInput("c1", "delegate", { endTurn: true }), withInput("c2", "read_file", { path: "a" })],
        toolResults: [result("c1", "delegate", receipt("calm-teal-owl")), result("c2", "read_file", "text")],
      }),
    ).toBeNull();
    expect(
      explicitEndTurnDispatch({
        toolCalls: [withInput("c1", "task", { endTurn: true })],
        toolResults: [result("c1", "task", { success: false, error: "worker_role_refused" })],
      }),
    ).toBeNull();
  });
  it("text is empty when the model wrote nothing in that step", () => {
    expect(
      explicitEndTurnDispatch({
        toolCalls: [withInput("c1", "task", { endTurn: true })],
        toolResults: [result("c1", "task", receipt("brisk-amber-fox", "general"))],
      })?.text,
    ).toBe("");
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

describe("endTurn intent surface", () => {
  const props = (tool: unknown) =>
    (
      asSchema((tool as { inputSchema: Parameters<typeof asSchema>[0] }).inputSchema).jsonSchema as {
        properties: Record<string, { type?: string; description?: string }>;
      }
    ).properties;

  it("orchestrator delegate/task schemas offer an optional boolean endTurn; worker schemas do not", () => {
    const cwd = mkdtempSync(join(tmpdir(), "endturn-schema-"));
    const run = vi.fn().mockResolvedValue({ success: true, output: "receipt" });
    try {
      const bash = new BashTool(cwd);
      const root = createBuiltinTools(bash, "agent", {
        executionRole: "orchestrator",
        hasWakePoll: true,
        runTask: run,
        runDelegation: run,
      });
      for (const name of ["delegate", "task"] as const) {
        const endTurn = props(root[name])?.endTurn;
        expect(endTurn?.type).toBe("boolean");
        expect(endTurn?.description).toContain("last action this turn");
      }
      // An orchestrator that no wake poll re-wakes (headless, Telegram) never sees the flag.
      const headless = createBuiltinTools(bash, "agent", {
        executionRole: "orchestrator",
        runTask: run,
        runDelegation: run,
      });
      for (const name of ["delegate", "task"] as const) expect(props(headless[name])).not.toHaveProperty("endTurn");
      const worker = createBuiltinTools(bash, "agent", { executionRole: "worker", runTask: run, runDelegation: run });
      for (const name of ["delegate", "task"] as const)
        if (worker[name]) expect(props(worker[name])).not.toHaveProperty("endTurn");
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("the orchestrator contract tells the model to write its update in the dispatch step and set endTurn", () => {
    expect(ORCHESTRATOR_CONTRACT).toContain("When only background jobs remain, end the turn; each result wakes you.");
    expect(ORCHESTRATOR_CONTRACT).toContain("endTurn:true");
  });
});
