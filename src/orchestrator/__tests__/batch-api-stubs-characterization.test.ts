/**
 * batch-api-stubs-characterization.test.ts — pins the CURRENT behaviour of the
 * Phase 0 batch-API stubs and `createTools` before they move out of
 * orchestrator.ts (P1 split, Task 4). Coverage at 5672902d left them unexercised.
 *
 * Reachable, and pinned here through an `Agent` built with `{ batchApi: true }`:
 * - `toolSetToBatchTools` throws (the batch sub-agent path, model with client tools)
 * - `createBatch` throws (same path, model without client tools, so the tool
 *   conversion is skipped and the client options are built first)
 * - `createTools` forwards to `createBuiltinTools` (via the BatchTurnRunner deps):
 *   mode defaults to "agent", and only the listed options are forwarded.
 *
 * Unreachable: `addBatchRequests`, `pollBatchRequestResult` and
 * `getBatchChatCompletion` are only called after `createBatch` returns, and
 * `createBatch` always throws first.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { getProviderCapabilities } from "../../providers/capabilities.js";
import type { ProviderId } from "../../providers/types.js";
import type { BashTool } from "../../tools/bash";
import * as registry from "../../tools/registry.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";

vi.mock("../../tools/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/registry.js")>();
  return { ...actual, createBuiltinTools: vi.fn(actual.createBuiltinTools) };
});

const PHASE0 = "Batch API not available in Phase 0. Use standard streaming mode.";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let chosen: (typeof MODELS)[number];
let home: string;
let cwd: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find(
    (row) =>
      row.provider &&
      row.supportsClientTools !== false &&
      !getProviderCapabilities(row.provider as ProviderId).usesResponsesAPI(row),
  );
  if (!found) throw new Error("No chat-completions catalog fixture with client tools");
  chosen = found;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== chosen.id);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  cwd = process.cwd();
  home = mkdtempSync(join(tmpdir(), "batch-stubs-"));
  process.chdir(home);
  agent = new Agent("fixture-key", undefined, chosen.id, 5, {
    batchApi: true,
    persistSession: false,
    executionRole: "infrastructure",
  });
  vi.mocked(registry.createBuiltinTools).mockClear();
});

afterEach(async () => {
  await agent.cleanup();
  process.chdir(cwd);
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function batchArgs(modelInfo: Record<string, unknown>, signal: AbortSignal) {
  return {
    request: { agent: "explore", description: "batch stub probe", prompt: "probe" },
    childMessages: [],
    childSystem: "child system",
    childRuntime: { modelId: chosen.id, modelInfo },
    childTools: {},
    maxSteps: 1,
    initialDetail: "starting",
    subAgentCapState: {},
    signal,
  };
}

describe("runTaskRequestBatch with batchApi: true — the Phase 0 stubs", () => {
  it("a model with client tools stops at toolSetToBatchTools, before any client options are built", async () => {
    const clientOptions = vi.spyOn(agent, "getBatchClientOptions");
    const signal = new AbortController().signal;

    const err = await agent.runTaskRequestBatch(batchArgs({ ...chosen }, signal)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(PHASE0);
    expect((err as Error).stack).toContain("toolSetToBatchTools");
    expect(clientOptions).not.toHaveBeenCalled();
  });

  it("a model without client tools skips the conversion, builds client options, then stops at createBatch", async () => {
    const clientOptions = vi.spyOn(agent, "getBatchClientOptions");
    const signal = new AbortController().signal;

    const err = await agent
      .runTaskRequestBatch(batchArgs({ ...chosen, supportsClientTools: false }, signal))
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(PHASE0);
    expect((err as Error).stack).toContain("createBatch");
    expect(clientOptions).toHaveBeenCalledTimes(1);
    expect(clientOptions).toHaveBeenCalledWith(signal);
    expect(clientOptions.mock.results[0]).toStrictEqual({
      type: "return",
      value: { apiKey: "fixture-key", baseURL: agent.baseURL ?? undefined, signal },
    });
  });
});

describe("createTools via the BatchTurnRunner deps", () => {
  const bash = { getCwd: () => process.cwd() } as unknown as BashTool;

  function passThrough() {
    return {
      runTask: vi.fn(),
      runDelegation: vi.fn(),
      readDelegation: vi.fn(),
      sendDelegation: vi.fn(),
      acceptDelegation: vi.fn(),
      startCouncil: vi.fn(),
      listDelegations: vi.fn(),
      killDelegation: vi.fn(),
      sessionId: "sess-batch",
      modelId: "model-batch",
    };
  }

  function builtinCallsFor(b: BashTool) {
    return vi.mocked(registry.createBuiltinTools).mock.calls.filter((call) => call[0] === b);
  }

  it("forwards exactly the listed options to createBuiltinTools (mode undefined -> agent)", () => {
    const deps = agent._buildBatchTurnRunnerDeps();
    const opts = passThrough();
    const dropped = { scheduleManager: { tag: "sched" }, subagents: [{ tag: "sub" }], sendTelegramFile: vi.fn() };

    deps.createTools(bash, agent.getProvider(), undefined, { ...opts, ...dropped });

    const calls = builtinCallsFor(bash);
    expect(calls).toHaveLength(1);
    const [b, mode, forwarded] = calls[0]!;
    expect(b).toBe(bash);
    expect(mode).toBe("agent");
    // toStrictEqual: the key set is exact — scheduleManager / subagents /
    // sendTelegramFile are NOT forwarded, every listed key is present.
    expect(forwarded).toStrictEqual({
      executionRole: "infrastructure",
      hasWakePoll: agent.hasWakePoll,
      credentialedProvider: agent.providerId,
      runTask: opts.runTask,
      runDelegation: opts.runDelegation,
      readDelegation: opts.readDelegation,
      sendDelegation: opts.sendDelegation,
      acceptDelegation: opts.acceptDelegation,
      startCouncil: opts.startCouncil,
      startPlanReview: expect.any(Function),
      readPlanReview: expect.any(Function),
      verifyWorkerEvidence: expect.any(Function),
      deliverableReport: expect.any(Function),
      // requestPlanReviewBudget() returns undefined for a non-orchestrator role.
      planReviewBudget: undefined,
      listDelegations: opts.listDelegations,
      killDelegation: opts.killDelegation,
      modelId: "model-batch",
      sessionId: "sess-batch",
    });
  });

  it("a null mode also defaults to agent; an explicit mode is passed through", () => {
    const deps = agent._buildBatchTurnRunnerDeps();

    deps.createTools(bash, agent.getProvider(), null, passThrough());
    deps.createTools(bash, agent.getProvider(), "ask", passThrough());

    expect(builtinCallsFor(bash).map((call) => call[1])).toStrictEqual(["agent", "ask"]);
  });

  it("omitted options are forwarded as undefined keys", () => {
    const deps = agent._buildBatchTurnRunnerDeps();

    deps.createTools(bash, agent.getProvider(), "agent", {});

    const forwarded = builtinCallsFor(bash)[0]![2] as Record<string, unknown>;
    for (const key of [
      "runTask",
      "runDelegation",
      "readDelegation",
      "sendDelegation",
      "acceptDelegation",
      "startCouncil",
      "listDelegations",
      "killDelegation",
      "modelId",
      "sessionId",
    ]) {
      expect(Object.hasOwn(forwarded, key), key).toBe(true);
      expect(forwarded[key], key).toBeUndefined();
    }
  });
});
