/**
 * Characterization of the two turn-runner dependency builders on Agent
 * (`_buildMessageProcessorDeps`, `_buildBatchTurnRunnerDeps`) before their logic moves
 * into one-job modules and they share one base (docs/superpowers/plans/2026-12-19-agent-phase3.md).
 *
 * Pins: every getter reads the Agent field at use time (late binding), every setter
 * writes it, every delegator forwards its arguments, and the closures with real logic
 * (consult-parent arms, the four fail-closed human-handler guards, tool-load telemetry,
 * steer drain, setMessages guard, enterIdeal) behave as today.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog } from "../../models/registry.js";
import * as db from "../../storage/db.js";
import * as storage from "../../storage/index.js";
import * as transcript from "../../storage/transcript.js";
import { logger } from "../../utils/logger.js";
import { ASK_USER_DISMISSED } from "../ask-user.js";
import { isInteractivePaused } from "../interactive-pause.js";
import { Agent } from "../orchestrator.js";
import { getReactiveDelegationThresholdChars } from "../reactive-delegation.js";
import * as taskRequestBatch from "../task-request-batch.js";

const MODEL = "deepseek-v4-flash";

type AnyAgent = any;

let home: string;
let cwd: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  cwd = process.cwd();
  home = mkdtempSync(join(tmpdir(), "deps-closures-"));
  process.chdir(home);
  agent = new Agent("fixture-key", undefined, MODEL, 5, { persistSession: false, executionRole: "infrastructure" });
});

afterEach(async () => {
  await agent.cleanup();
  process.chdir(cwd);
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const processorDeps = () => agent._buildMessageProcessorDeps();
const batchDeps = () => agent._buildBatchTurnRunnerDeps();

/** Swap the Agent field after the deps were built; the deps must see the new value. */
function expectLateBound(deps: AnyAgent, key: string, field: string): void {
  const original = agent[field];
  const sentinel = { sentinel: key };
  try {
    agent[field] = sentinel;
    expect(deps[key]).toBe(sentinel);
  } finally {
    agent[field] = original;
  }
}

describe("late-bound getters", () => {
  const shared: Array<[string, string]> = [
    ["bash", "bash"],
    ["mode", "mode"],
    ["maxToolRounds", "maxToolRounds"],
    ["hardMaxToolRounds", "hardMaxToolRounds"],
    ["schedules", "schedules"],
    ["sendTelegramFile", "sendTelegramFile"],
    ["executionRole", "executionRole"],
  ];
  const processorOnly: Array<[string, string]> = [
    ["session", "session"],
    ["sessionStore", "sessionStore"],
    ["modelId", "modelId"],
    ["hasWakePoll", "hasWakePoll"],
    ["providerId", "providerId"],
    ["batchApi", "batchApi"],
    ["explicitStepLimit", "explicitStepLimit"],
    ["permissionMode", "permissionMode"],
    ["externalAbortContext", "externalAbortContext"],
    ["pendingCalls", "pendingCalls"],
    ["councilManager", "councilManager"],
    ["crossTurnDedup", "_crossTurnDedup"],
    ["readBudget", "_readBudget"],
    ["priorWarningIdsInSession", "_priorWarningIdsInSession"],
    ["sessionEEGuidance", "_sessionEEGuidance"],
    ["flowReady", "_flowReady"],
    ["conversation", "conversation"],
  ];

  it.each([...shared, ...processorOnly])("processor deps.%s reads Agent.%s at use time", (key, field) => {
    const deps = processorDeps();
    expectLateBound(deps, key, field);
  });

  it.each([...shared, ["maxTokens", "maxTokens"]])("batch deps.%s reads Agent.%s at use time", (key, field) => {
    const deps = batchDeps();
    expectLateBound(deps, key, field);
  });

  it("messages is the conversation's current view in both builders, read at use time", () => {
    const p = processorDeps();
    const b = batchDeps();
    agent.getConversationForTest().replaceAll([{ role: "user", content: "late" }]);
    expect(p.messages).toBe(agent.getConversationForTest().view());
    expect(b.messages).toBe(agent.getConversationForTest().view());
  });

  it("planReviewBudget and reasoningEffort are computed per read in both builders", () => {
    const budget = vi.spyOn(agent, "requestPlanReviewBudget").mockReturnValue("BUDGET");
    const effort = vi.spyOn(agent, "getReasoningEffort").mockReturnValue("EFFORT");
    for (const deps of [processorDeps(), batchDeps()]) {
      expect(deps.planReviewBudget).toBe("BUDGET");
      expect(deps.reasoningEffort).toBe("EFFORT");
    }
    expect(budget).toHaveBeenCalledTimes(2);
    expect(effort).toHaveBeenCalledTimes(2);
  });

  it("requestHistory is the Agent's own history, captured once", () => {
    expect(processorDeps().requestHistory).toBe(agent._requestHistory);
  });

  it("batch getSessionId reads the session at call time", () => {
    const deps = batchDeps();
    expect(deps.getSessionId()).toBeNull();
    agent.session = { id: "late-session" };
    expect(deps.getSessionId()).toBe("late-session");
  });
});

describe("getters and setters write through to the Agent", () => {
  it.each([
    ["getAbortController", "setAbortController", "abortController"],
    ["getSessionStartHookFired", "setSessionStartHookFired", "sessionStartHookFired"],
    ["getPlanContext", "setPlanContext", "planContext"],
    ["getResumeDigest", "setResumeDigest", "_resumeDigest"],
    ["getPendingCwdNote", "setPendingCwdNote", "_pendingCwdNote"],
    ["getCompactedThisTurn", "setCompactedThisTurn", "_compactedThisTurn"],
    ["getTurnAssistantReasoning", "setTurnAssistantReasoning", "_turnAssistantReasoning"],
  ])("processor %s / %s map to Agent.%s", (getter, setter, field) => {
    const deps = processorDeps();
    const value = { v: field };
    deps[setter](value);
    expect(agent[field]).toBe(value);
    const other = { v: "other" };
    agent[field] = other;
    expect(deps[getter]()).toBe(other);
  });

  it.each([
    ["setPilActive", "_pilActive"],
    ["setPilEnrichmentDelta", "_pilEnrichmentDelta"],
    ["setCurrentCallId", "_currentCallId"],
    ["setLastProviderOptionsShape", "_lastProviderOptionsShape"],
    ["setLastPromptBreakdown", "_lastPromptBreakdown"],
    ["setTurnUserGoalExcerpt", "_turnUserGoalExcerpt"],
    ["setPriorWarningIdsInSession", "_priorWarningIdsInSession"],
  ])("processor %s writes Agent.%s", (setter, field) => {
    const value = { v: setter };
    processorDeps()[setter](value);
    expect(agent[field]).toBe(value);
  });

  it("batch compacted-this-turn and provider-options-shape write through", () => {
    const deps = batchDeps();
    deps.setCompactedThisTurn(true);
    expect(agent._compactedThisTurn).toBe(true);
    agent._compactedThisTurn = false;
    expect(deps.getCompactedThisTurn()).toBe(false);
    deps.setLastProviderOptionsShape("shape-x");
    expect(agent._lastProviderOptionsShape).toBe("shape-x");
  });

  it("getActiveRunId reads the run id at call time", () => {
    const deps = processorDeps();
    agent._activeRunId = "run-late";
    expect(deps.getActiveRunId()).toBe("run-late");
  });

  it("appendTurnAssistantReasoning keeps only the last 400 chars", () => {
    const deps = processorDeps();
    agent._turnAssistantReasoning = "a".repeat(390);
    deps.appendTurnAssistantReasoning("b".repeat(20));
    expect(agent._turnAssistantReasoning).toBe("a".repeat(380) + "b".repeat(20));
  });
});

describe("delegators forward their arguments", () => {
  const shared: Array<[string, string]> = [
    ["getCompactionSettings", "getCompactionSettings"],
    ["compactForContext", "compactForContext"],
    ["extendHardCeilingForAutoCompaction", "extendHardCeilingForAutoCompaction"],
    ["postTurnCompact", "postTurnCompact"],
    ["runTask", "runTask"],
    ["runDelegation", "runDelegation"],
    ["readDelegation", "readDelegation"],
    ["sendDelegation", "sendDelegation"],
    ["acceptDelegation", "acceptDelegation"],
    ["startCouncil", "startCouncil"],
    ["startPlanReview", "startPlanReview"],
    ["readPlanReview", "readPlanReview"],
    ["listDelegations", "listDelegations"],
    ["killDelegation", "killDelegation"],
    ["discardAbortedTurn", "discardAbortedTurn"],
    ["recordUsage", "recordUsage"],
    ["noteDeliberateCompaction", "noteCacheCompaction"],
    ["getCompactionStats", "getCompactionStats"],
    ["getContextProtection", "getContextProtection"],
  ];
  const processorOnly: Array<[string, string]> = [
    ["requireProvider", "requireProvider"],
    ["emitSubagentStatus", "emitSubagentStatus"],
    ["fireHook", "fireHook"],
    ["consumeBackgroundNotifications", "consumeNotificationsForTurn"],
    ["initOAuthProvider", "_initOAuthProvider"],
    ["buildRecentTurnsSummary", "_buildRecentTurnsSummary"],
    ["estimateProjectSize", "_estimateProjectSize"],
    ["countFilesTouched", "_countFilesTouched"],
    ["deliverableReport", "deliverableReport"],
    ["appendMidTurnMessages", "appendMidTurnMessages"],
    ["runCouncilV2", "runCouncilV2"],
    ["processMessage", "processMessage"],
    ["processMessageBatchTurn", "processMessageBatchTurn"],
  ];
  const ARGS = ["a1", "a2", "a3", "a4", "a5", "a6"];
  const arity = (key: string) =>
    ({
      compactForContext: 6,
      postTurnCompact: 4,
      sendDelegation: 6,
      recordUsage: 4,
      runTask: 2,
      runDelegation: 2,
      readDelegation: 2,
      startPlanReview: 2,
      fireHook: 2,
      runCouncilV2: 2,
      processMessage: 3,
      getCompactionSettings: 1,
      acceptDelegation: 1,
      startCouncil: 1,
      readPlanReview: 1,
      killDelegation: 1,
      discardAbortedTurn: 1,
      emitSubagentStatus: 1,
      appendMidTurnMessages: 1,
      processMessageBatchTurn: 1,
      getBatchClientOptions: 1,
    })[key] ?? 0;

  it.each([...shared, ...processorOnly])("processor deps.%s calls Agent.%s", (key, method) => {
    const spy = vi.spyOn(agent, method).mockReturnValue("RESULT");
    const args = ARGS.slice(0, arity(key));
    expect(processorDeps()[key](...args)).toBe("RESULT");
    expect(spy).toHaveBeenCalledWith(...args);
  });

  it.each([
    ...shared,
    ["getBatchClientOptions", "getBatchClientOptions"],
  ])("batch deps.%s calls Agent.%s", (key, method) => {
    const spy = vi.spyOn(agent, method).mockReturnValue("RESULT");
    const args = ARGS.slice(0, arity(key));
    expect(batchDeps()[key](...args)).toBe("RESULT");
    expect(spy).toHaveBeenCalledWith(...args);
  });

  it("appendCompletedTurn persists then acknowledges in both builders", () => {
    const order: string[] = [];
    vi.spyOn(agent, "appendCompletedTurn").mockImplementation(() => order.push("append"));
    vi.spyOn(agent, "acknowledgeProcessedResults").mockImplementation(() => order.push("ack"));
    processorDeps().appendCompletedTurn("u", ["a"]);
    batchDeps().appendCompletedTurn("u", ["a"]);
    expect(order).toEqual(["append", "ack", "append", "ack"]);
    expect(agent.appendCompletedTurn).toHaveBeenCalledWith("u", ["a"]);
    expect(agent.acknowledgeProcessedResults).toHaveBeenCalledWith(["a"]);
  });

  it("worker evidence and ask-user job titles come from the delegation manager", () => {
    vi.spyOn(agent.delegations, "verifyWorkerEvidence").mockReturnValue("EVIDENCE");
    vi.spyOn(agent.delegations, "ownedJobTitle").mockReturnValue("TITLE");
    expect(processorDeps().verifyWorkerEvidence()).toBe("EVIDENCE");
    expect(processorDeps().resolveAskUserJobTitle("job-1")).toBe("TITLE");
    expect(agent.delegations.ownedJobTitle).toHaveBeenCalledWith("job-1");
  });

  it("batch executeBatchToolCall forwards to the module function", () => {
    const spy = vi.spyOn(taskRequestBatch, "executeBatchToolCall").mockReturnValue("RESULT" as never);
    expect(batchDeps().executeBatchToolCall("tools", "call", "msgs", "signal")).toBe("RESULT");
    expect(spy).toHaveBeenCalledWith("tools", "call", "msgs", "signal");
  });
});

describe("closures with their own logic", () => {
  it("consultParentSession answers without a session, without a parent, and refuses a missing model", async () => {
    expect(await processorDeps().consultParentSession("q")).toBe("No active session found to consult.");

    agent.session = { id: "child-1" };
    let row: { parent_session_id: string | null } = { parent_session_id: null };
    const prepare = vi.fn(() => ({ get: () => row }));
    vi.spyOn(db, "getDatabase").mockReturnValue({ prepare } as never);
    expect(await processorDeps().consultParentSession("q")).toBe("No parent session found to consult.");
    expect(prepare).toHaveBeenCalledWith("SELECT parent_session_id FROM sessions WHERE id = ?");

    row = { parent_session_id: "parent-1" };
    vi.spyOn(transcript, "loadTranscriptState").mockReturnValue({ messages: [], seqs: [] } as never);
    agent.sessionStore = { getRequiredSession: () => ({ model: undefined }) };
    await expect(processorDeps().consultParentSession("q")).rejects.toThrow(
      "Parent session model is unavailable: parent-1",
    );
    agent.sessionStore = null;
    await expect(processorDeps().consultParentSession("q")).rejects.toThrow(
      "Parent session model is unavailable: parent-1",
    );
  });

  it("askToolApproval fails closed without a handler, on abort and on a crash, and pauses while asking", async () => {
    const info = { toolName: "bash", toolCallId: "c1" };
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    expect(await processorDeps().askToolApproval(info)).toBe("no-approver");
    expect(warn).toHaveBeenCalledWith(
      "orchestrator",
      "askToolApproval: no approval decision possible — not running the tool",
      { toolName: "bash", toolCallId: "c1", reason: "no approval handler registered" },
    );

    const handler = vi.fn(async () => {
      expect(isInteractivePaused()).toBe(true);
      return "approve";
    });
    agent.setToolApprovalHandler(handler);
    const aborted = new AbortController();
    aborted.abort();
    expect(await processorDeps().askToolApproval(info, aborted.signal)).toBe("no-approver");
    expect(handler).not.toHaveBeenCalled();
    expect(warn).toHaveBeenLastCalledWith(
      "orchestrator",
      expect.any(String),
      expect.objectContaining({ reason: "turn aborted" }),
    );

    expect(await processorDeps().askToolApproval(info)).toBe("approve");
    expect(isInteractivePaused()).toBe(false);

    agent.setToolApprovalHandler(async () => {
      throw new Error("card crashed");
    });
    expect(await processorDeps().askToolApproval(info)).toBe("no-approver");
    expect(isInteractivePaused()).toBe(false);
    expect(error).toHaveBeenCalledWith("orchestrator", "askToolApproval handler crashed — not running the tool", {
      toolName: "bash",
      toolCallId: "c1",
      error: expect.any(Error),
    });
  });

  it("askToolLoopContinue stops without a handler or on a crash", async () => {
    expect(await processorDeps().askToolLoopContinue({})).toBe("stop");
    agent.setToolLoopCapHandler(async () => "continue");
    expect(await processorDeps().askToolLoopContinue({})).toBe("continue");
    const error = vi.spyOn(logger, "error");
    agent.setToolLoopCapHandler(async () => {
      throw new Error("cap crashed");
    });
    expect(await processorDeps().askToolLoopContinue({})).toBe("stop");
    expect(error).toHaveBeenCalledWith("orchestrator", "askToolLoopContinue crashed", { error: expect.any(Error) });
  });

  it("askSafetyOverride blocks without a handler or on a crash", async () => {
    const warn = vi.spyOn(logger, "warn");
    const info = { kind: "rm-rf", reason: "deletes home" };
    expect(await processorDeps().askSafetyOverride(info)).toEqual({ action: "block" });
    expect(warn).toHaveBeenCalledWith(
      "orchestrator",
      "askSafetyOverride called but no handler registered — blocking rm-rf: deletes home",
    );
    agent.setSafetyOverrideHandler(async () => ({ action: "allow" }));
    expect(await processorDeps().askSafetyOverride(info)).toEqual({ action: "allow" });
    const error = vi.spyOn(logger, "error");
    agent.setSafetyOverrideHandler(async () => {
      throw new Error("override crashed");
    });
    expect(await processorDeps().askSafetyOverride(info)).toEqual({ action: "block" });
    expect(error).toHaveBeenCalledWith("orchestrator", "askSafetyOverride crashed", { error: expect.any(Error) });
  });

  it("askUser returns the dismissed sentinel without a handler or on a crash, and pauses while asking", async () => {
    const warn = vi.spyOn(logger, "warn");
    expect(await processorDeps().askUser({ question: "q" })).toBe(ASK_USER_DISMISSED);
    expect(warn).toHaveBeenCalledWith(
      "orchestrator",
      "askUser called but no handler registered — returning dismissed sentinel",
    );
    agent.setAskUserHandler(async () => {
      expect(isInteractivePaused()).toBe(true);
      return "answer";
    });
    expect(await processorDeps().askUser({ question: "q" })).toBe("answer");
    expect(isInteractivePaused()).toBe(false);
    const error = vi.spyOn(logger, "error");
    agent.setAskUserHandler(async () => {
      throw new Error("ask crashed");
    });
    expect(await processorDeps().askUser({ question: "q" })).toBe(ASK_USER_DISMISSED);
    expect(isInteractivePaused()).toBe(false);
    expect(error).toHaveBeenCalledWith("orchestrator", "askUser crashed", { error: expect.any(Error) });
  });

  it("reportTurnToolLoad records the load, counts turns, and logs heavy-turn telemetry best-effort", () => {
    const log = vi.spyOn(storage, "logInteraction").mockImplementation(() => undefined as never);
    const deps = processorDeps();
    deps.reportTurnToolLoad(Number.NaN);
    expect(agent._lastTurnToolChars).toBe(0);
    expect(agent._turnLoadOrdinal).toBe(1);

    const heavy = getReactiveDelegationThresholdChars();
    deps.reportTurnToolLoad(heavy);
    expect(log).not.toHaveBeenCalled(); // no session yet

    agent.session = { id: "s-heavy" };
    agent.sessionStore = { getSessionKind: () => "subagent" };
    deps.reportTurnToolLoad(heavy);
    expect(agent._lastTurnToolChars).toBe(heavy);
    expect(log).toHaveBeenCalledWith("s-heavy", "turn_tool_load", {
      data: { chars: heavy, ordinal: 3, coldFirstTurn: false, isolated: true, kind: "subagent", threshold: heavy },
    });

    deps.reportTurnToolLoad(heavy - 1);
    expect(log).toHaveBeenCalledTimes(1);

    const debug = vi.spyOn(logger, "debug");
    log.mockImplementation(() => {
      throw new Error("log broke");
    });
    deps.reportTurnToolLoad(heavy);
    expect(debug).toHaveBeenCalledWith("orchestrator", "turn_tool_load telemetry failed (best-effort)", {
      error: "log broke",
    });
  });

  it("drainSteerMessages records the drained texts as in flight", () => {
    expect(processorDeps().drainSteerMessages()).toEqual([]);
    expect(agent._steersInFlight).toEqual([]);
    agent.setSteerDrain(() => [{ text: "one" }, { text: "two" }]);
    expect(processorDeps().drainSteerMessages()).toEqual([{ text: "one" }, { text: "two" }]);
    expect(agent._steersInFlight).toEqual(["one", "two"]);
  });

  it("setMessages refuses a rewrite that changes the message count", () => {
    agent.getConversationForTest().replaceAll([{ role: "user", content: "only" }]);
    expect(() => processorDeps().setMessages([])).toThrow("setMessages: rewrite has 0 messages, expected 1");
  });

  it("enterIdeal records the pending request for after the turn", () => {
    processorDeps().enterIdeal("an idea");
    expect(agent._pendingEnterIdeal).toEqual({ idea: "an idea" });
  });
});
