/**
 * Goldens for the Agent's delegation tool surface before it moves into
 * delegation-surface.ts (orchestrator phase 4, docs/superpowers/plans/2026-12-20-orchestrator-phase4.md).
 *
 * Pins what the existing suites leave open: the SubagentStart/Stop and TaskCreated/Completed
 * hook payloads, the ask/plan-mode worker_role_refused refusal, the three worker launch
 * settings literals (delegate, council, plan review — key order included) and their
 * un-elevated permission mode, listDelegations' formatting, and the kill/accept refusals.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getModelInfo, loadCatalog, MODELS } from "../../models/registry.js";
import { authModeForModel } from "../../providers/runtime.js";
import { logger } from "../../utils/logger.js";
import * as settings from "../../utils/settings.js";
import * as policy from "../orchestration-policy.js";
import { Agent } from "../orchestrator.js";
import { StreamRunner } from "../stream-runner.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let modelId: string;
let provider: string;
let otherModelId: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
  provider = found.provider as string;
  const other = MODELS.find((row) => row.provider && row.provider !== provider);
  if (!other) throw new Error("No catalog fixture on a second provider");
  otherModelId = other.id;
});

function makeAgent(executionRole: "orchestrator" | "infrastructure", permissionMode = "safe"): AnyAgent {
  return new Agent("fixture-key", undefined, modelId, 7, {
    persistSession: false,
    executionRole: executionRole as never,
    permissionMode: permissionMode as never,
  });
}

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== modelId);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  vi.stubEnv("MUONROI_MAX_PARALLEL_DELEGATIONS", "");
  agent = makeAgent("infrastructure");
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const request = (extra: Record<string, unknown> = {}) => ({
  agent: "general",
  description: "fixture task",
  prompt: "do the fixture work",
  ...extra,
});

describe("worker_role_refused", () => {
  it("runTask and runDelegation refuse non-explore workers outside agent mode", async () => {
    const delegate = vi.spyOn(agent, "runDelegation");
    agent.mode = "ask";
    const refusal = {
      success: false,
      output: "worker_role_refused: ask/plan mode permits read-only exploration only.",
    };
    expect(await agent.runTask(request())).toEqual(refusal);
    expect(delegate).not.toHaveBeenCalled();
    delegate.mockRestore();
    const start = vi.spyOn(agent.delegations, "start");
    expect(await agent.runDelegation(request())).toEqual(refusal);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("hook payloads", () => {
  it("an inline runTask fires SubagentStart, reports activity, then SubagentStop with the result", async () => {
    const hooks = vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    const status = vi.spyOn(agent, "emitSubagentStatus");
    vi.spyOn(agent, "runTaskRequest").mockImplementation(async (...args: unknown[]) => {
      const onActivity = args[1] as (d: string) => void;
      onActivity("reading files");
      return { success: true, output: "done" };
    });

    const result = await agent.runTask(request());

    expect(result).toEqual({ success: true, output: "done" });
    const cwd = agent.getCwd();
    expect(hooks.mock.calls.map((c) => c[0])).toEqual([
      {
        hook_event_name: "SubagentStart",
        agent_type: "general",
        description: "fixture task",
        session_id: undefined,
        cwd,
      },
      {
        hook_event_name: "SubagentStop",
        agent_type: "general",
        description: "fixture task",
        success: true,
        session_id: undefined,
        cwd,
      },
    ]);
    expect(status.mock.calls).toEqual([
      [{ agent: "general", description: "fixture task", detail: "reading files" }],
      [null],
    ]);
  });

  it("a registry delegate fires TaskCreated and TaskCompleted; a native task only TaskCreated", async () => {
    const hooks = vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    vi.spyOn(agent.delegations, "list").mockResolvedValue([]);
    vi.spyOn(agent.delegations, "start").mockResolvedValue({ success: true, output: "started" });
    vi.spyOn(agent.delegations, "startTask").mockResolvedValue({ success: true, output: "launched" });
    const cwd = agent.getCwd();
    const created = {
      hook_event_name: "TaskCreated",
      agent_type: "general",
      description: "fixture task",
      session_id: undefined,
      cwd,
    };

    expect(await agent.runDelegation(request())).toEqual({ success: true, output: "started" });
    expect(hooks.mock.calls.map((c) => c[0])).toEqual([
      created,
      {
        hook_event_name: "TaskCompleted",
        agent_type: "general",
        description: "fixture task",
        success: true,
        session_id: undefined,
        cwd,
      },
    ]);

    hooks.mockClear();
    expect(await agent.runDelegation(request(), undefined, true)).toEqual({ success: true, output: "launched" });
    expect(hooks.mock.calls.map((c) => c[0])).toEqual([created]);
  });

  it("a failing start becomes a Delegation failed result, reported to TaskCompleted", async () => {
    const hooks = vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    vi.spyOn(agent.delegations, "list").mockResolvedValue([]);
    vi.spyOn(agent.delegations, "start").mockRejectedValue(new Error("registry full"));
    expect(await agent.runDelegation(request())).toEqual({
      success: false,
      output: "Delegation failed: registry full",
    });
    expect(hooks.mock.calls.at(-1)?.[0]).toMatchObject({ hook_event_name: "TaskCompleted", success: false });
  });
});

describe("worker launch settings", () => {
  it("delegate: the request's own worker credentials, batch flag and round cap", async () => {
    vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    vi.spyOn(agent.delegations, "list").mockResolvedValue([]);
    const start = vi.spyOn(agent.delegations, "start").mockResolvedValue({ success: true, output: "ok" });
    const bash = agent.bash;

    await agent.runDelegation(request({ modelId, maxToolRounds: 3 }));
    expect(Object.entries(start.mock.calls[0]![1] as object)).toEqual([
      ["model", modelId],
      ["sandboxMode", bash.getSandboxMode()],
      ["sandboxSettings", bash.getSandboxSettings()],
      ["maxToolRounds", 3],
      ["maxTokens", agent.maxTokens],
      ["batchApi", false],
      ["permissionMode", "safe"],
      ["workerProviderId", provider],
      ["workerAuthMode", authModeForModel(modelId)],
      ["workerApiKey", "fixture-key"],
    ]);

    await agent.runDelegation(request({ modelId: otherModelId }));
    expect(Object.entries(start.mock.calls[1]![1] as object)).toEqual([
      ["model", modelId],
      ["sandboxMode", bash.getSandboxMode()],
      ["sandboxSettings", bash.getSandboxSettings()],
      ["maxToolRounds", 7],
      ["maxTokens", agent.maxTokens],
      ["batchApi", false],
      ["permissionMode", "safe"],
      ["workerProviderId", getModelInfo(otherModelId)?.provider],
      ["workerAuthMode", authModeForModel(otherModelId)],
      ["workerApiKey", undefined],
    ]);

    await agent.runDelegation(request());
    expect(Object.entries(start.mock.calls[2]![1] as object)).toEqual([
      ["model", modelId],
      ["sandboxMode", bash.getSandboxMode()],
      ["sandboxSettings", bash.getSandboxSettings()],
      ["maxToolRounds", 7],
      ["maxTokens", agent.maxTokens],
      ["batchApi", false],
      ["permissionMode", "safe"],
      ["workerProviderId", undefined],
      ["workerAuthMode", undefined],
      ["workerApiKey", undefined],
    ]);
  });

  it("council and plan review: main's own credentials, never the oauth sentinel", async () => {
    await agent.cleanup();
    agent = makeAgent("orchestrator", "yolo");
    vi.spyOn(agent.delegations, "list").mockResolvedValue([]);
    const council = vi.spyOn(agent.delegations, "startCouncil").mockResolvedValue({ success: true, output: "c" });
    const review = vi.spyOn(agent.delegations, "startPlanReview").mockResolvedValue({ success: true, output: "r" });
    const bash = agent.bash;
    const expected = (apiKey: string | undefined) => [
      ["model", modelId],
      ["sandboxMode", bash.getSandboxMode()],
      ["sandboxSettings", bash.getSandboxSettings()],
      ["maxToolRounds", 7],
      ["maxTokens", agent.maxTokens],
      ["permissionMode", "yolo"],
      ["workerAuthMode", authModeForModel(modelId)],
      ["workerProviderId", provider],
      ["workerApiKey", apiKey],
    ];
    const input = { topic: "t", reason: "r", context: "c", outputContract: "o" };

    expect(await agent.startCouncil(input)).toEqual({ success: true, output: "c" });
    expect(council.mock.calls[0]![0]).toBe(input);
    expect(Object.entries(council.mock.calls[0]![1] as object)).toEqual(expected("fixture-key"));

    const signal = new AbortController().signal;
    expect(await agent.startPlanReview({ planPath: "p" }, signal)).toEqual({ success: true, output: "r" });
    expect(review.mock.calls[0]![2]).toBe(signal);
    expect(Object.entries(review.mock.calls[0]![1] as object)).toEqual(expected("fixture-key"));

    agent.apiKey = "oauth";
    await agent.startCouncil(input);
    expect(Object.entries(council.mock.calls[1]![1] as object)).toEqual(expected(undefined));
  });

  it("an /ideal elevation is not handed to workers: they launch at the mode it restores", async () => {
    await agent.cleanup();
    agent = makeAgent("orchestrator", "safe");
    vi.spyOn(agent.delegations, "list").mockResolvedValue([]);
    const council = vi.spyOn(agent.delegations, "startCouncil").mockResolvedValue({ success: true, output: "c" });
    const review = vi.spyOn(agent.delegations, "startPlanReview").mockResolvedValue({ success: true, output: "r" });
    agent.beginAutonomousElevation();
    try {
      expect(agent.effectivePermissionMode).toBe("auto-edit");
      await agent.startCouncil({ topic: "t", reason: "r", context: "c", outputContract: "o" });
      await agent.startPlanReview({ planPath: "p" });
      expect((council.mock.calls[0]![1] as { permissionMode: string }).permissionMode).toBe("safe");
      expect((review.mock.calls[0]![1] as { permissionMode: string }).permissionMode).toBe("safe");
    } finally {
      agent.endAutonomousElevation();
    }

    await agent.cleanup();
    agent = makeAgent("infrastructure", "safe");
    vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    vi.spyOn(agent.delegations, "list").mockResolvedValue([]);
    const start = vi.spyOn(agent.delegations, "start").mockResolvedValue({ success: true, output: "ok" });
    agent.beginAutonomousElevation();
    try {
      await agent.runDelegation(request());
      expect((start.mock.calls[0]![1] as { permissionMode: string }).permissionMode).toBe("safe");
    } finally {
      agent.endAutonomousElevation();
    }
  });

  it("council and plan review are main-only", async () => {
    const council = vi.spyOn(agent.delegations, "startCouncil");
    expect(await agent.startCouncil({ topic: "t", reason: "r", context: "c", outputContract: "o" })).toEqual({
      success: false,
      output: "Only main may convene a background council.",
    });
    expect(await agent.startPlanReview({ planPath: "p" })).toEqual({
      success: false,
      output: "Only main may dispatch a native background plan review.",
    });
    await expect(agent.readPlanReview({ planPath: "p" })).rejects.toThrow(
      "Only main may complete a native plan review.",
    );
    expect(council).not.toHaveBeenCalled();
  });
});

describe("listDelegations", () => {
  it("formats every delegation with its execution, delivery and acknowledgement state", async () => {
    vi.spyOn(agent.delegations, "list").mockResolvedValue([
      { id: "job-run", status: "running", description: "Running job", summary: "working" },
      {
        id: "job-done",
        status: "complete",
        description: "",
        summary: "finished",
        deliveryStatus: "acknowledged",
        resultVersion: "v1",
        failureKind: "none-really",
        effects: { wrote: 1 },
        writtenPaths: ["a.ts"],
        writeConflictPaths: ["b.ts"],
        writeScope: ["src/"],
        writeScopeVersion: 2,
      },
      { id: "job-pending", status: "error", description: "Failed job", summary: "boom", resultVersion: "v2" },
    ]);

    const result = await agent.listDelegations();

    expect(result.success).toBe(true);
    expect(result.output).toBe(
      [
        "## Delegations",
        "",
        "- `job-run` [execution=running] [delivery=pending] [ack=not_ready] Running job",
        "  working",
        "- `job-done` [execution=complete] [delivery=delivered] [ack=acknowledged] job-done",
        "  finished",
        "  failureKind=none-really",
        '  effects={"wrote":1}',
        '  writtenPaths=["a.ts"]',
        '  writeConflictPaths=["b.ts"] (file changed since worker read)',
        '  writeScopeVersion=2 writeScope=["src/"]',
        "  resultVersion=v1",
        "- `job-pending` [execution=error] [delivery=pending] [ack=pending] Failed job",
        "  boom",
        "  resultVersion=v2",
      ].join("\n"),
    );
  });

  it("reports an empty registry and a registry read failure", async () => {
    const list = vi.spyOn(agent.delegations, "list").mockResolvedValueOnce([]);
    expect(await agent.listDelegations()).toEqual({ success: true, output: "No delegations found for this project." });
    list.mockRejectedValueOnce(new Error("locked"));
    expect(await agent.listDelegations()).toEqual({ success: false, output: "Failed to list delegations: locked" });
  });
});

describe("kill and accept", () => {
  it("killDelegation turns a registry failure into a result", async () => {
    vi.spyOn(agent.delegations, "kill").mockRejectedValueOnce(new Error("no such job"));
    expect(await agent.killDelegation("j1")).toEqual({
      success: false,
      output: "Failed to terminate delegation: no such job",
    });
  });

  it("stopBackgroundJob needs a delegation or a process", async () => {
    expect(await agent.stopBackgroundJob({})).toEqual({ success: false, output: "No background job given." });
  });

  it("acceptDelegation is refused off main and inside a helper child; main forwards it", async () => {
    const accept = vi.spyOn(agent.delegations, "accept").mockResolvedValue({ success: true, output: "accepted" });
    const refusal = { success: false, output: "Only the owning main may accept implementation evidence." };
    expect(await agent.acceptDelegation({ id: "j1" })).toEqual(refusal);

    await agent.cleanup();
    agent = makeAgent("orchestrator");
    const mainAccept = vi.spyOn(agent.delegations, "accept").mockResolvedValue({ success: true, output: "accepted" });
    agent._helperParentSessionId = "parent-1";
    agent.session = { id: "child-1" };
    expect(await agent.acceptDelegation({ id: "j1" })).toEqual(refusal);
    agent.session = { id: "parent-1" };
    expect(await agent.acceptDelegation({ id: "j1" })).toEqual({ success: true, output: "accepted" });
    expect(mainAccept).toHaveBeenCalledWith({ id: "j1" });
    expect(accept).not.toHaveBeenCalled();
    agent.session = null;
    agent._helperParentSessionId = null;
  });
});

describe("refusals before launch", () => {
  it("main refuses a worker selection the policy rejects, in runTask and runDelegation, and logs it", async () => {
    await agent.cleanup();
    agent = makeAgent("orchestrator");
    const file = vi.spyOn(logger, "file");
    const delegate = vi.spyOn(agent, "runDelegation");
    const bad = request({ modelId: "no-such-model-fixture" });
    const task = await agent.runTask(bad);
    expect(task.success).toBe(false);
    expect(delegate).not.toHaveBeenCalled();
    expect(file).toHaveBeenCalledWith("warn", "orchestrator", "Worker dispatch refused", { error: task.output });
    delegate.mockRestore();

    const start = vi.spyOn(agent.delegations, "start");
    const direct = await agent.runDelegation(bad);
    expect(direct).toEqual(task);
    expect(file).toHaveBeenCalledWith("warn", "orchestrator", "Background dispatch refused", { error: task.output });
    expect(start).not.toHaveBeenCalled();
  });

  it("main refuses a provider whose worker already failed auth before delegating", async () => {
    await agent.cleanup();
    agent = makeAgent("orchestrator");
    vi.spyOn(policy, "validateWorkerSelection").mockImplementation(async (r) => r);
    vi.spyOn(agent, "workerAuthFanoutRefusal").mockResolvedValue("auth fan-out refused");
    const delegate = vi.spyOn(agent, "runDelegation");
    expect(await agent.runTask(request({ agent: "explore" }))).toEqual({
      success: false,
      output: "auth fan-out refused",
    });
    expect(delegate).not.toHaveBeenCalled();
  });

  it("main delegates every task and waits for a foreground one; a background one returns the receipt", async () => {
    await agent.cleanup();
    agent = makeAgent("orchestrator");
    const validate = vi.spyOn(policy, "validateWorkerSelection").mockImplementation(async (r) => r);
    vi.spyOn(agent, "workerAuthFanoutRefusal").mockResolvedValue(null);
    const receipt = { success: true, output: "launched", delegation: { id: "job-9" } };
    const delegate = vi.spyOn(agent, "runDelegation").mockResolvedValue(receipt);
    const wait = vi.spyOn(agent, "waitForDelegation").mockResolvedValue({ success: true, output: "result" });
    const signal = new AbortController().signal;
    expect(await agent.runTask(request({ agent: "explore" }), signal)).toEqual({ success: true, output: "result" });
    expect(delegate).toHaveBeenCalledWith(expect.objectContaining({ agent: "explore" }), signal, true);
    expect(wait).toHaveBeenCalledWith("job-9", signal);
    expect(await agent.runTask(request({ agent: "explore", background: true }))).toBe(receipt);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ agent: "explore" }), provider, modelId);
  });

  it("an aborted or over-capacity delegate is refused; a capacity note is appended to a launch", async () => {
    vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    const start = vi.spyOn(agent.delegations, "start").mockResolvedValue({ success: true, output: "ok" });
    const aborted = new AbortController();
    aborted.abort();
    expect(await agent.runDelegation(request(), aborted.signal)).toEqual({ success: false, output: "[Cancelled]" });

    const parallel = vi.spyOn(agent, "parallelDelegationRefusal").mockResolvedValueOnce("too many agents");
    expect(await agent.runDelegation(request())).toEqual({ success: false, output: "too many agents" });
    expect(start).not.toHaveBeenCalled();

    parallel.mockResolvedValue(null);
    vi.spyOn(agent, "delegationCapacityNote").mockResolvedValue("Capacity: 2 agents");
    expect(await agent.runDelegation(request())).toEqual({ success: true, output: "ok\nCapacity: 2 agents" });
  });

  it("an aborted delegate whose start throws rethrows instead of reporting a failure", async () => {
    vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    vi.spyOn(agent, "parallelDelegationRefusal").mockResolvedValue(null);
    const controller = new AbortController();
    vi.spyOn(agent.delegations, "start").mockImplementation(async () => {
      controller.abort();
      throw new Error("aborted mid-start");
    });
    await expect(agent.runDelegation(request(), controller.signal)).rejects.toThrow("aborted mid-start");
  });
});

describe("readDelegation", () => {
  it("reads a tool artifact, a paged result, and reports a read failure", async () => {
    const artifact = vi.spyOn(agent.delegations, "readToolArtifact").mockResolvedValue({ success: true, output: "A" });
    const read = vi.spyOn(agent.delegations, "readResult").mockResolvedValue({ success: true, output: "R" });
    expect(await agent.readDelegation("j1", { toolCallId: "t1", resultVersion: "v", offset: 2, maxChars: 9 })).toEqual({
      success: true,
      output: "A",
    });
    expect(artifact).toHaveBeenCalledWith("j1", "t1", "v", 2, 9);
    expect(await agent.readDelegation("j1", { offset: 4 })).toEqual({ success: true, output: "R" });
    expect(read).toHaveBeenLastCalledWith("j1", true, { offset: 4, maxChars: undefined });
    agent._helperParentSessionId = "parent-1";
    agent.session = { id: "child-1" };
    await agent.readDelegation("j1");
    expect(read).toHaveBeenLastCalledWith("j1", false, undefined);
    agent.session = null;
    agent._helperParentSessionId = null;

    read.mockRejectedValueOnce(new Error("gone"));
    expect(await agent.readDelegation("j1")).toEqual({ success: false, output: "Failed to read delegation: gone" });
  });
});

describe("runTaskRequest's stream-runner dependencies", () => {
  it("read the Agent at call time and hand workers the un-elevated permission mode", async () => {
    let deps: AnyAgent;
    vi.spyOn(StreamRunner.prototype, "run").mockImplementation(async function (this: AnyAgent) {
      deps = this.deps;
      return { success: true, output: "ran" };
    });
    vi.spyOn(agent, "_initOAuthProvider").mockResolvedValue(undefined);
    expect(await agent.runTaskRequest(request())).toEqual({ success: true, output: "ran" });

    agent.beginAutonomousElevation();
    expect(deps.getPermissionMode()).toBe("safe");
    agent.endAutonomousElevation();
    expect(deps.getModelId()).toBe(modelId);
    agent.modelId = "late-model";
    expect(deps.getModelId()).toBe("late-model");
    agent.modelId = modelId;
    expect(deps.getProviderId()).toBe(provider);
    expect(deps.getBash()).toBe(agent.bash);
    expect(deps.getMaxToolRounds()).toBe(7);
    expect(deps.getMaxTokens()).toBe(agent.maxTokens);
    expect(deps.isBatchApiEnabled()).toBe(false);
    expect(deps.getCrossTurnDedup()).toBe(agent._crossTurnDedup);
    expect(deps.getReadBudget()).toBe(agent._readBudget);
    expect(deps.getSessionId()).toBeUndefined();
    expect(deps.getPromptCacheSessionId()).toBe(agent.getPromptCacheSessionId());
    deps.setCurrentCallId("call-7");
    expect(agent._currentCallId).toBe("call-7");
    deps.setLastProviderOptionsShape("shape-7");
    expect(agent._lastProviderOptionsShape).toBe("shape-7");
    const resolve = vi.spyOn(agent, "_resolveModelForTask").mockReturnValue("tier-model");
    expect(deps.resolveModelForTask("explore")).toBe("tier-model");
    expect(resolve).toHaveBeenCalledWith("explore");
    const record = vi.spyOn(agent, "recordUsage").mockImplementation(() => undefined);
    deps.recordUsage({ inputTokens: 1 }, "task", "m", "s");
    expect(record).toHaveBeenCalledWith({ inputTokens: 1 }, "task", "m", "s");
    const batch = vi.spyOn(agent, "runTaskRequestBatch").mockResolvedValue({ success: true, output: "batched" });
    expect(await deps.runTaskRequestBatch({ x: 1 })).toEqual({ success: true, output: "batched" });
    expect(batch).toHaveBeenCalledWith({ x: 1 });
  });
});
