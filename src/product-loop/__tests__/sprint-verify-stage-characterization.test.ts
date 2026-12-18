/**
 * sprint-verify-stage-characterization.test.ts — pins the CURRENT behaviour of
 * the verify-stage helpers (regions C and I of sprint-runner.ts) before they
 * move out (P1 split, Task 5). Coverage at 2a861175 left these paths
 * unexercised: the MUONROI_DEBUG_VERIFY echo, the human-pause re-arm of the
 * TOTAL budget, the throw path and its timer cleanup, salvage of a rejected
 * (work-threw) stage, the salvage error path, the "rejected" wording, an
 * undefined salvage payload, and buildVerifyAgent's cwd / sandbox accessors
 * and no-processMessageFn path.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { ToolResult } from "../../types/index.js";

vi.mock("../../verify/orchestrator.js", () => ({ runVerifyOrchestration: vi.fn() }));

import {
  __resetInteractivePauseForTests,
  beginInteractivePause,
  endInteractivePause,
} from "../../orchestrator/interactive-pause.js";
import { logger } from "../../utils/logger.js";
import type { SandboxSettings } from "../../utils/settings.js";
import { runVerifyOrchestration } from "../../verify/orchestrator.js";
import { buildVerifyAgent, computeVerifyBudget, runVerifyWithWatchdog, type VerifyBudget } from "../sprint-runner.js";
import type { DriverContext } from "../types.js";

type OrchestrationOpts = { abortSignal?: AbortSignal; onProgress?: (d: string) => void };
const orchestration = runVerifyOrchestration as unknown as ReturnType<typeof vi.fn>;
const AGENT = {} as never;
const WATCHDOG_FIRED = "[sprint-runner] verify watchdog fired";
const REJECTED_WORDING =
  "; the aborted stage rejected instead of returning a partial, so nothing could be recovered (see the log)";

const budgetOf = (ms: number): VerifyBudget => computeVerifyBudget(null, { floorMs: ms, ceilingMs: ms, multiplier: 1 });

/** The orchestration never settles on its own; on abort it runs `onAbort`. */
function onAbort(handler: (resolve: (r: ToolResult) => void, reject: (e: unknown) => void) => void): void {
  orchestration.mockImplementation(
    (_agent: unknown, opts?: OrchestrationOpts) =>
      new Promise<ToolResult>((resolve, reject) => {
        // A zero budget aborts before the orchestration is even started.
        if (opts?.abortSignal?.aborted) handler(resolve, reject);
        else opts?.abortSignal?.addEventListener("abort", () => handler(resolve, reject), { once: true });
      }),
  );
}

const savedDebug = process.env.MUONROI_DEBUG_VERIFY;
const savedSalvage = process.env.MUONROI_SPRINT_VERIFY_SALVAGE_MS;
let consoleErr: MockInstance<typeof console.error>;
let loggerErr: MockInstance<typeof logger.error>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  orchestration.mockReset();
  __resetInteractivePauseForTests();
  delete process.env.MUONROI_DEBUG_VERIFY;
  process.env.MUONROI_SPRINT_VERIFY_SALVAGE_MS = "50";
  consoleErr = vi.spyOn(console, "error").mockImplementation(() => undefined);
  loggerErr = vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetInteractivePauseForTests();
  if (savedDebug === undefined) delete process.env.MUONROI_DEBUG_VERIFY;
  else process.env.MUONROI_DEBUG_VERIFY = savedDebug;
  if (savedSalvage === undefined) delete process.env.MUONROI_SPRINT_VERIFY_SALVAGE_MS;
  else process.env.MUONROI_SPRINT_VERIFY_SALVAGE_MS = savedSalvage;
});

describe("runVerifyWithWatchdog — debug echo and human pause (total mode)", () => {
  it("echoes each progress beat to stderr when MUONROI_DEBUG_VERIFY=1", async () => {
    process.env.MUONROI_DEBUG_VERIFY = "1";
    orchestration.mockImplementation(async (_agent: unknown, opts?: OrchestrationOpts) => {
      opts?.onProgress?.("step one");
      return { success: true, output: "ok" } as ToolResult;
    });
    await expect(runVerifyWithWatchdog(AGENT, "run-d", 3, { budget: budgetOf(1_000) })).resolves.toEqual({
      success: true,
      output: "ok",
    });
    expect(consoleErr).toHaveBeenCalledWith("[verify:sprint-3] step one");
  });

  it("re-arms while a card is open, extends the total by the pause, then fires and reports it", async () => {
    onAbort((resolve) => resolve({ success: false, output: "partial text" } as ToolResult));
    beginInteractivePause();
    const p = runVerifyWithWatchdog(AGENT, "run-h", 4, { budget: budgetOf(1_000) });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(loggerErr).not.toHaveBeenCalled();

    endInteractivePause();
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await p;

    expect(loggerErr.mock.calls[0]?.[1]).toBe(WATCHDOG_FIRED);
    expect(loggerErr.mock.calls[0]?.[2]).toMatchObject({ mode: "total", humanPauseMs: 3_000, budgetMs: 1_000 });
    expect(result.success).toBe(false);
    expect(result.output).toBe("partial text");
    expect(result.error).toBe(
      "verify-timeout: verify stage exceeded its 1s budget (sprint 4, run run-h) and was aborted after 4.0s; " +
        "budget = the 1s floor; no verify baseline cost was recorded for this run, so nothing could be derived from it; " +
        "observed 0 stage activity events — nothing was seen coming from the verify stage; " +
        "a human question was open for 3.0s of that window — the budget did not run while it was, " +
        "so this deadline was reached on non-paused time; " +
        "cause not diagnosed — only the observations above were measured; " +
        "the stage's partial report was kept (12 chars) — read it as a PARTIAL verification " +
        "(what it did establish, and what it could not run), never as a verdict",
    );
  });
});

describe("runVerifyWithWatchdog — throw path and timers", () => {
  it("a non-Error rejection before the deadline becomes verify-error and leaves no timer armed", async () => {
    orchestration.mockImplementation(() => Promise.reject("orchestration blew up"));
    await expect(runVerifyWithWatchdog(AGENT, "run-t", 5, { budget: budgetOf(1_000) })).resolves.toEqual({
      success: false,
      output: "",
      error: "verify-error: orchestration blew up",
    });
    expect(consoleErr).toHaveBeenCalledWith(
      "[sprint-runner] verify stage threw (sprint 5, run run-t): orchestration blew up",
    );
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(loggerErr).not.toHaveBeenCalled();
  });

  it("a zero budget fires synchronously and leaves no timer behind", async () => {
    onAbort((resolve) => resolve({ success: false, output: "early" } as ToolResult));
    const zero: VerifyBudget = { ...budgetOf(1_000), budgetMs: 0 };
    const result = await runVerifyWithWatchdog(AGENT, "run-z", 6, { budget: zero });
    expect(result.output).toBe("early");
    expect(result.error).toMatch(/^verify-timeout: verify stage exceeded its 0s budget \(sprint 6, run run-z\)/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("runVerifyWithWatchdog — salvage after the deadline", () => {
  const fireAndSettle = async (sprintN: number) => {
    const p = runVerifyWithWatchdog(AGENT, "run-s", sprintN, { budget: budgetOf(100) });
    await vi.advanceTimersByTimeAsync(100);
    return p;
  };

  it("an Error rejection on abort is salvaged as 'rejected' and logged with its stack", async () => {
    onAbort((_resolve, reject) => reject(new Error("aborted hard")));
    const result = await fireAndSettle(7);
    expect(result.output).toBe("");
    expect(result.error?.endsWith(REJECTED_WORDING)).toBe(true);
    const call = loggerErr.mock.calls.find(
      (c) => c[1] === "[sprint-runner] aborted verify stage rejected instead of returning a partial",
    );
    expect(call?.[2]).toMatchObject({ runId: "run-s", sprintN: 7, error: "aborted hard" });
    expect(Array.isArray((call?.[2] as { stack?: unknown }).stack)).toBe(true);
  });

  it("a non-Error rejection on abort is logged via String() with no stack", async () => {
    onAbort((_resolve, reject) => reject("plain abort"));
    const result = await fireAndSettle(8);
    expect(result.error?.endsWith(REJECTED_WORDING)).toBe(true);
    expect(loggerErr).toHaveBeenCalledWith(
      "orchestrator",
      "[sprint-runner] aborted verify stage rejected instead of returning a partial",
      { runId: "run-s", sprintN: 8, error: "plain abort", stack: undefined },
    );
  });

  it("a payload that throws while being read takes the salvage error path (Error and non-Error)", async () => {
    onAbort((resolve) =>
      resolve({
        success: false,
        output: {
          trim: () => {
            throw new Error("bad payload");
          },
        },
      } as unknown as ToolResult),
    );
    const r1 = await fireAndSettle(9);
    expect(r1.error?.endsWith(REJECTED_WORDING)).toBe(true);
    const call = loggerErr.mock.calls.find(
      (c) => c[1] === "[sprint-runner] salvaging the aborted verify payload failed",
    );
    expect(call?.[2]).toMatchObject({ runId: "run-s", sprintN: 9, error: "bad payload" });
    expect(Array.isArray((call?.[2] as { stack?: unknown }).stack)).toBe(true);

    loggerErr.mockClear();
    onAbort((resolve) =>
      resolve({
        success: false,
        output: {
          trim: () => {
            throw "unreadable";
          },
        },
      } as unknown as ToolResult),
    );
    const r2 = await fireAndSettle(10);
    expect(r2.error?.endsWith(REJECTED_WORDING)).toBe(true);
    expect(loggerErr).toHaveBeenCalledWith(
      "orchestrator",
      "[sprint-runner] salvaging the aborted verify payload failed",
      {
        runId: "run-s",
        sprintN: 10,
        error: "unreadable",
        stack: undefined,
      },
    );
  });

  it("an answer with no output field is an empty payload", async () => {
    onAbort((resolve) => resolve({ success: false } as ToolResult));
    const result = await fireAndSettle(11);
    expect(result.output).toBe("");
    expect(
      result.error?.endsWith(
        "; the stage answered the abort but had produced nothing, so there is no partial report to read",
      ),
    ).toBe(true);
  });
});

describe("buildVerifyAgent", () => {
  it("exposes the cwd, a settable sandbox, and a synthetic success without processMessageFn", async () => {
    const agent = buildVerifyAgent({ runId: "run-a" } as unknown as DriverContext, "/work/tree");
    expect(agent.getCwd()).toBe("/work/tree");
    expect(agent.getSandboxSettings()).toEqual({});
    const next = { mode: "workspace-write" } as unknown as SandboxSettings;
    agent.setSandboxSettings(next);
    expect(agent.getSandboxSettings()).toBe(next);
    await expect(agent.detectVerifyRecipe()).resolves.toBeNull();
    await expect(
      agent.runTaskRequest({ agent: "verify", description: "d", prompt: "p" } as never, undefined, undefined),
    ).resolves.toEqual({ success: true, output: "" });
  });
});
