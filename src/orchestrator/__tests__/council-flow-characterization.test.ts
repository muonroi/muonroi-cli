/**
 * council-flow-characterization.test.ts — pins runCouncilV2's run lifecycle
 * (orchestrator.ts:3888-4192 at b0d48e76, 49/76 statements) before it moves into
 * council-flows.ts (Agent split phase 2, cluster G):
 *
 * - abort-controller ownership: a top-level run creates `agent.abortController`,
 *   threads its signal into runCouncil, and clears it on exit; a nested run (a
 *   controller already set) leaves the owner's controller alone;
 * - the continuation: only an owning run with a synthesis, no resolved
 *   post-debate action and no returnOnly re-enters processMessage;
 * - a run aborted mid-debate returns without committing the synthesis;
 * - runIsolatedTask goes through agent.runTaskRequest with the council signal
 *   and clears the subagent status afterwards; userModelMessage records the turn.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModels, registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";

type CouncilOpts = {
  signal?: AbortSignal;
  runIsolatedTask: (request: unknown) => Promise<unknown>;
  onPostDebateAction: (action: string) => void;
  onIntentLocked: (kind: string) => void;
};

const fixture = vi.hoisted(() => ({
  synthesis: "COUNCIL_ADVICE" as string | null,
  during: null as null | ((opts: CouncilOpts) => Promise<void> | void),
  opts: null as CouncilOpts | null,
}));

vi.mock("../../council/index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runCouncil: async function* (...args: unknown[]) {
    const opts = args[8] as CouncilOpts;
    fixture.opts = opts;
    yield { type: "content", content: "debating" };
    await fixture.during?.(opts);
    yield { type: "done" };
    return fixture.synthesis;
  },
  extractReadableSynthesis: (value: string) => `readable:${value}`,
  buildNeutralPostCouncilContinuation: (value: string) => `Continue from ${value}`,
}));

import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let cwd: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "council-flow-"));
  agent = new Agent("fixture-key", undefined, getTestModels().fast, 2, {
    persistSession: false,
    executionRole: "infrastructure",
  });
  vi.spyOn(agent.bash, "getCwd").mockReturnValue(cwd);
  fixture.synthesis = "COUNCIL_ADVICE";
  fixture.during = null;
  fixture.opts = null;
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const BASE = { infrastructure: true, skipClarification: true, skipPil: true, suppressPostDebate: true };

async function drain(options: Record<string, unknown>): Promise<Array<{ type: string; content?: string }>> {
  const chunks: Array<{ type: string; content?: string }> = [];
  for await (const chunk of agent.runCouncilV2("Topic", { ...BASE, ...options })) chunks.push(chunk);
  return chunks;
}

function stubProcessMessage() {
  return vi.spyOn(agent, "processMessage").mockImplementation(async function* () {
    yield { type: "content", content: "continued" };
    yield { type: "done" };
  });
}

describe("runCouncilV2 abort-controller ownership", () => {
  it("a top-level run owns a controller for the run, threads its signal, and clears it on exit", async () => {
    let during: AbortController | null = null;
    fixture.during = () => {
      during = agent.abortController;
    };
    stubProcessMessage();

    await drain({ returnOnly: true });

    expect(during).toBeInstanceOf(AbortController);
    expect(fixture.opts!.signal).toBeDefined();
    expect(fixture.opts!.signal!.aborted).toBe(false);
    (during as unknown as AbortController).abort();
    expect(fixture.opts!.signal!.aborted).toBe(true);
    expect(agent.abortController).toBeNull();
  });

  it("a nested run keeps the owner's controller and never starts a continuation", async () => {
    const owner = new AbortController();
    agent.abortController = owner;
    const process = stubProcessMessage();

    const chunks = await drain({});

    expect(agent.abortController).toBe(owner);
    expect(process).not.toHaveBeenCalled();
    expect(chunks.at(-1)).toEqual({ type: "done" });
    expect(agent.getCouncilSynthesis()).toBe("COUNCIL_ADVICE");
  });

  it("an owning run with a synthesis continues in processMessage with the neutral continuation", async () => {
    const process = stubProcessMessage();

    const chunks = await drain({});

    expect(process).toHaveBeenCalledTimes(1);
    expect(process.mock.calls[0]![0]).toBe("Continue from COUNCIL_ADVICE");
    expect(chunks.map((c) => c.content ?? c.type)).toEqual([
      "debating",
      "\n[Continuing with the debate conclusion…]\n",
      "continued",
      "done",
    ]);
    expect(agent.councilManager.isContinuation).toBeFalsy();
  });

  it("a resolved post-debate action, returnOnly or an empty synthesis end with done and no continuation", async () => {
    const process = stubProcessMessage();
    fixture.during = (opts) => opts.onPostDebateAction("save_exit");
    expect((await drain({})).at(-1)).toEqual({ type: "done" });
    expect(agent.councilManager.lastPostDebateAction).toBe("save_exit");

    fixture.during = null;
    expect((await drain({ returnOnly: true })).at(-1)).toEqual({ type: "done" });
    fixture.synthesis = "";
    expect((await drain({})).at(-1)).toEqual({ type: "done" });
    expect(process).not.toHaveBeenCalled();
  });

  it("a run aborted mid-debate returns without committing the synthesis or a done", async () => {
    stubProcessMessage();
    fixture.during = () => agent.abort();
    const before = agent.getCouncilSynthesis();

    const chunks = await drain({});

    expect(chunks).toEqual([{ type: "content", content: "debating" }]);
    expect(agent.getCouncilSynthesis()).toBe(before);
    expect(agent.abortController).toBeNull();
  });
});

describe("runCouncilV2 host wiring", () => {
  it("runIsolatedTask runs through agent.runTaskRequest with the council signal and clears the status", async () => {
    const task = vi.spyOn(agent, "runTaskRequest").mockImplementation(async (...args: unknown[]) => {
      (args[1] as (d: string) => void)("reading files");
      return { success: true, output: "research done" };
    });
    const status = vi.spyOn(agent, "emitSubagentStatus");
    const request = { agent: "explore", description: "research", prompt: "look" };
    let result: unknown;
    fixture.during = async (opts) => {
      result = await opts.runIsolatedTask(request);
    };

    await drain({ returnOnly: true });

    expect(result).toEqual({ success: true, output: "research done" });
    expect(task.mock.calls[0]![0]).toBe(request);
    expect(task.mock.calls[0]![2]).toBe(fixture.opts!.signal);
    expect(status.mock.calls).toEqual([
      [{ agent: "explore", description: "research", detail: "reading files" }],
      [null],
    ]);
  });

  it("onIntentLocked relays to the council manager, and userModelMessage records the readable synthesis", async () => {
    const append = vi.spyOn(agent, "appendCompletedTurn");
    fixture.during = (opts) => opts.onIntentLocked("evaluation");
    const user = { role: "user", content: "/council Topic" };

    await drain({ returnOnly: true, userModelMessage: user });

    expect(agent.councilManager.lastIntentKind).toBe("evaluation");
    expect(append).toHaveBeenCalledWith(user, [{ role: "assistant", content: "readable:COUNCIL_ADVICE" }]);
  });
});
