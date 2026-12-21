import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../orchestrator.js";

const stub = vi.hoisted(() => ({ record: vi.fn(), bill: vi.fn(), ground: vi.fn(), tui: vi.fn() }));
vi.mock("../../storage/index.js", async (original) => ({
  ...(await original<object>()),
  recordUsageEvent: stub.record,
}));
vi.mock("../usage-accounting.js", () => ({ applyUsageAccounting: stub.bill }));
vi.mock("../worker-grounding.js", async (original) => ({
  ...(await original<object>()),
  surfaceWorkerGrounding: stub.ground,
}));
vi.mock("../../utils/logger.js", async (original) => ({ ...(await original<object>()), isTuiActive: stub.tui }));

// Calling with partial, non-Agent owners is part of the existing private test surface.
const methods = Agent.prototype as unknown as {
  recordUsage: (usage?: { inputTokens: number }, source?: string, model?: string, shape?: string | null) => void;
  sendDelegation: (
    id: string,
    message: string,
    reply: string | undefined,
    call: string,
    signal?: AbortSignal,
    scope?: string[],
  ) => Promise<unknown>;
  waitForDelegation: (id: string, signal?: AbortSignal) => Promise<unknown>;
};
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("usage event ordering", () => {
  it("attributes the persisted sequence before reset and reads the live sequence again before billing", () => {
    const owner = {
      session: { id: "first" },
      conversation: { seqs: vi.fn().mockReturnValueOnce([7, null]).mockReturnValueOnce([8]) },
      _pilActive: true,
      _pilEnrichmentDelta: 22,
      _lastProviderOptionsShape: "shape",
      _lastPromptBreakdown: { tool: 2 },
      executionRole: "orchestrator",
      providerId: "provider",
      modelId: "leader",
      ownsSessionCost: true,
      observeCacheBreak: vi.fn(() => {
        owner.modelId = "after-cache";
      }),
    };
    const emitEvent = vi.fn();
    vi.stubGlobal("__muonroiAgentRuntime", { emitEvent });
    const usage = { inputTokens: 7 };
    methods.recordUsage.call(owner, usage, "message", "billed", null);
    expect(stub.record).toHaveBeenCalledWith("first", "message", "billed", usage, 7, true, 22, null);
    expect(owner).toMatchObject({ _pilActive: false, _pilEnrichmentDelta: 0, _lastProviderOptionsShape: null });
    expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "usage", messageSeq: 8, model: "billed" }));
    expect(stub.record).toHaveBeenCalledBefore(emitEvent);
    expect(emitEvent).toHaveBeenCalledBefore(owner.observeCacheBreak);
    expect(owner.observeCacheBreak).toHaveBeenCalledBefore(stub.bill);
    expect(stub.bill).toHaveBeenCalledWith(
      expect.objectContaining({ displayModel: "after-cache", breakdown: { tool: 2 } }),
    );
  });
  it("preserves shape on a task and tolerates a failing sidechannel without a session", () => {
    const owner = {
      session: { id: "s" } as { id: string } | null,
      conversation: { seqs: () => [] },
      modelId: "default",
      _lastProviderOptionsShape: "shape",
      _pilActive: true,
    };
    methods.recordUsage.call(owner);
    expect(stub.bill).not.toHaveBeenCalled();
    methods.recordUsage.call(owner, { inputTokens: 1 }, "task");
    expect(stub.record).toHaveBeenCalledWith("s", "task", "default", { inputTokens: 1 }, null, false, 0, "shape");
    expect(owner._pilActive).toBe(true);
    expect(owner._lastProviderOptionsShape).toBe("shape");
    owner.session = null;
    vi.stubGlobal("__muonroiAgentRuntime", {
      emitEvent() {
        throw new Error("closed fixture");
      },
    });
    methods.recordUsage.call(owner, { inputTokens: 2 }, "task");
    expect(stub.record).toHaveBeenCalledTimes(1);
    expect(stub.bill).toHaveBeenCalledTimes(2);
  });
});

describe("worker messaging", () => {
  const signal = new AbortController().signal;
  it("declines foreign owners before reading the worker manager", async () => {
    for (const owner of [
      { executionRole: "worker" },
      { executionRole: "orchestrator", _helperParentSessionId: "parent", session: { id: "child" } },
    ]) {
      await expect(methods.sendDelegation.call(owner, "w", "text", "q", "call")).resolves.toEqual({
        success: false,
        output: "Only the owning main may send worker instructions/replies.",
      });
    }
  });
  it("keeps write scope, late-bound headless wait and the original abort signal", async () => {
    const wait = vi.fn(async () => ({ success: false, output: "cancelled" }));
    const owner = {
      executionRole: "orchestrator",
      waitForDelegation: vi.fn(),
      delegations: {
        sendMessage: vi.fn(async () => {
          owner.waitForDelegation = wait;
          return { success: true, output: "sent" };
        }),
      },
    };
    await expect(methods.sendDelegation.call(owner, "w", "text", "q", "call", signal, ["a"])).resolves.toEqual({
      success: false,
      output: "sent\n\ncancelled",
    });
    expect(owner.delegations.sendMessage).toHaveBeenCalledWith("w", "text", "q", "call", ["a"]);
    expect(wait).toHaveBeenCalledWith("w", signal);
  });
  it.each([
    [true, true],
    [false, false],
  ])("returns the original send result for tui=%s, success=%s", async (tui, success) => {
    stub.tui.mockReturnValue(tui);
    const sent = { success, output: "queued" };
    const sendMessage = vi.fn().mockResolvedValue(sent);
    const owner = { executionRole: "orchestrator", delegations: { sendMessage } };
    expect(await methods.sendDelegation.call(owner, "w", "text", "q", "call")).toBe(sent);
    expect(sendMessage).toHaveBeenCalledWith("w", "text", "q", "call");
  });
  it.each([
    [true, "status=running", 1],
    [false, "status=running", 0],
    [true, "complete", 0],
  ] as const)("grounds after notifications for success=%s, %s", async (success, output, count) => {
    const result = { success, output };
    const waitResult = vi.fn().mockResolvedValue(result);
    const consume = vi.fn().mockResolvedValue([]);
    const owner = { delegations: { waitResult }, consumeBackgroundNotifications: consume };
    expect(await methods.waitForDelegation.call(owner, "w", signal)).toBe(result);
    expect(waitResult).toHaveBeenCalledWith("w", signal);
    expect(consume).toHaveBeenCalledTimes(count);
    if (count) expect(consume).toHaveBeenCalledBefore(stub.ground);
    expect(stub.ground).toHaveBeenCalledWith(output, "w");
  });
});
