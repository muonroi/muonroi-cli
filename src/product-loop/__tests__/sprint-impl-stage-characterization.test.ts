/**
 * sprint-impl-stage-characterization.test.ts — pins the CURRENT behaviour of
 * the implementation-stage helpers (region E of sprint-runner.ts) before they
 * move out (P1 split, Task 3). Coverage at 2a861175 left these paths
 * unexercised: the isolated idle env override, the idle-watchdog timer
 * cleanup, a non-Error storage failure in logSprintImplError, the idle
 * timeout message without an idle budget, the unbounded deadline path, a
 * non-Error / late / deadline-surfaced rejection of the isolated work, and the
 * double-fire / after-fire guards of the deadline timers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logInteraction = vi.fn();
vi.mock("../../storage/index.js", () => ({
  logInteraction: (...args: unknown[]) => logInteraction(...args),
  logUIInteraction: vi.fn(),
}));

import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import {
  buildIsolatedImplTimeoutMessage,
  getIsolatedImplIdleTimeoutMs,
  IsolatedImplTimeoutError,
  logSprintImplError,
  withImplIdleWatchdog,
  withIsolatedImplDeadline,
} from "../sprint-runner.js";
import type { DriverContext } from "../types.js";

const DEADLINE_FIRED = "[sprint-runner] isolated impl deadline fired — child cancelled";
const LATE_REJECTION = "[sprint-runner] cancelled isolated impl task rejected after the deadline race";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("getIsolatedImplIdleTimeoutMs — env override", () => {
  const saved = {
    iso: process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS,
    impl: process.env.MUONROI_SPRINT_IMPL_IDLE_MS,
  };
  afterEach(() => {
    if (saved.iso === undefined) delete process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS;
    else process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS = saved.iso;
    if (saved.impl === undefined) delete process.env.MUONROI_SPRINT_IMPL_IDLE_MS;
    else process.env.MUONROI_SPRINT_IMPL_IDLE_MS = saved.impl;
  });

  it("a positive integer override wins", () => {
    process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS = "1234";
    expect(getIsolatedImplIdleTimeoutMs()).toBe(1234);
  });

  it("zero or non-numeric falls back to the streamed impl idle budget", () => {
    process.env.MUONROI_SPRINT_IMPL_IDLE_MS = "777";
    process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS = "0";
    expect(getIsolatedImplIdleTimeoutMs()).toBe(777);
    process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS = "abc";
    expect(getIsolatedImplIdleTimeoutMs()).toBe(777);
  });
});

describe("withImplIdleWatchdog — timer cleanup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const chunk = (content: string) => ({ type: "content", content }) as unknown as StreamChunk;

  it("clears the per-chunk idle timer and the total timer when the stream completes", async () => {
    async function* gen() {
      yield chunk("a");
      yield chunk("b");
    }
    const seen: StreamChunk[] = [];
    for await (const c of withImplIdleWatchdog(gen(), 1_000, 1, 5_000)) {
      seen.push(c);
      // Only the total timer survives between chunks: the idle timer of the
      // previous race was cleared in its finally.
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(seen).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears both timers when the wrapped stream throws, and rethrows its error", async () => {
    async function* gen(): AsyncGenerator<StreamChunk, void, unknown> {
      yield chunk("a");
      throw new Error("stream broke");
    }
    const run = async () => {
      for await (const _ of withImplIdleWatchdog(gen(), 1_000, 2, 5_000)) {
        // drain
      }
    };
    await expect(run()).rejects.toThrow("stream broke");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("logSprintImplError — non-Error storage failure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    logInteraction.mockReset();
  });

  it("logs a thrown non-Error value via String() and does not throw", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logInteraction.mockImplementation(() => {
      throw "db string failure";
    });
    const ctx = { runId: "run-s", sessionId: "sess-s" } as unknown as DriverContext;
    expect(() => logSprintImplError(ctx, { sprintN: 4, message: "boom", elapsedMs: 1, isolated: true })).not.toThrow();
    expect(errSpy).toHaveBeenCalledWith(
      "[sprint-runner] failed to persist implementation error (sprint 4): db string failure",
    );
  });
});

describe("buildIsolatedImplTimeoutMessage — idle cause without an idle budget", () => {
  it("reports 0s of silence when idleMs is absent", () => {
    expect(buildIsolatedImplTimeoutMessage({ sprintN: 3, totalMs: 60_000, elapsedMs: 1_500, cause: "idle" })).toBe(
      "isolated implementation stage saw no sub-agent activity for 0s (sprint 3) and was CANCELLED after 1.5s; " +
        "the 60s absolute ceiling was NOT reached — this was the SILENCE budget; " +
        "no sub-agent activity was instrumented for this call, so nothing further was observed; " +
        "cause not diagnosed — only the observations above were measured",
    );
  });
});

describe("withIsolatedImplDeadline — unbounded path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns and runs the task unbounded when there is no ceiling and no activity signal", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    let seen: AbortSignal | undefined;
    const result = await withIsolatedImplDeadline(
      async (signal) => {
        seen = signal;
        return "done";
      },
      Number.POSITIVE_INFINITY,
      5,
    );
    expect(result).toBe("done");
    expect(seen?.aborted).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "orchestrator",
      "[sprint-runner] isolated impl task is UNBOUNDED: no ceiling and no activity signal",
      { sprintN: 5, totalMs: Number.POSITIVE_INFINITY, idleMs: null, hasObserver: false },
    );
  });

  it("reports the idle budget it was given when only the observer is missing, and vice versa", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    await withIsolatedImplDeadline(async () => 1, Number.POSITIVE_INFINITY, 6, undefined, 250);
    await withIsolatedImplDeadline(
      async () => 2,
      Number.POSITIVE_INFINITY,
      7,
      () => ({ events: 0, lastEventAtMs: null }),
      undefined,
    );
    expect(warnSpy.mock.calls.map((c) => c[2])).toEqual([
      { sprintN: 6, totalMs: Number.POSITIVE_INFINITY, idleMs: 250, hasObserver: false },
      { sprintN: 7, totalMs: Number.POSITIVE_INFINITY, idleMs: null, hasObserver: true },
    ]);
  });
});

describe("withIsolatedImplDeadline — rejections of the isolated work", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rethrows a non-Error rejection unchanged when it beats the deadline", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await expect(withIsolatedImplDeadline(() => Promise.reject("plain failure"), 1_000, 1)).rejects.toBe(
      "plain failure",
    );
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("a rejection that surfaces synchronously on abort still reports the deadline, never a late rejection", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const run = (signal: AbortSignal) =>
      new Promise<string>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const err = await withIsolatedImplDeadline(run, 20, 2).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IsolatedImplTimeoutError);
    expect((err as IsolatedImplTimeoutError).timeoutCause).toBe("ceiling");
    await sleep(20);
    expect(errSpy.mock.calls.map((c) => c[1])).toEqual([DEADLINE_FIRED]);
  });

  it("logs a late non-Error rejection after the race settled, without a stack", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const run = (signal: AbortSignal) =>
      new Promise<string>((_, reject) => {
        signal.addEventListener("abort", () => setTimeout(() => reject("late failure"), 5), { once: true });
      });
    await expect(withIsolatedImplDeadline(run, 20, 3)).rejects.toBeInstanceOf(IsolatedImplTimeoutError);
    await vi.waitFor(() => expect(errSpy).toHaveBeenCalledTimes(2));
    expect(errSpy.mock.calls[0]?.[1]).toBe(DEADLINE_FIRED);
    expect(errSpy.mock.calls[1]).toEqual([
      "orchestrator",
      LATE_REJECTION,
      { sprintN: 3, totalMs: 20, error: "late failure", stack: undefined },
    ]);
  });
});

describe("withIsolatedImplDeadline — guards against a surviving timer", () => {
  // clearTimeout is stubbed to a no-op so the timer the first bound would
  // normally cancel still fires; the guards must keep the deadline single-shot.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a ceiling timer firing after the idle bound already fired is ignored", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => undefined);
    try {
      const err = await withIsolatedImplDeadline(
        () => new Promise<string>(() => {}),
        60,
        8,
        () => ({ events: 0, lastEventAtMs: null }),
        20,
      ).catch((e: unknown) => e);
      expect((err as IsolatedImplTimeoutError).timeoutCause).toBe("idle");
      await sleep(80); // past the 60ms ceiling, which still fires
      // The production clearTimeout went through the stub, so the surviving timer really ran.
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[1]).toBe(DEADLINE_FIRED);
    expect((errSpy.mock.calls[0]?.[2] as { cause: string }).cause).toBe("idle");
  });

  it("an idle timer firing after the ceiling already fired does not re-read the observer or fire again", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => undefined);
    const observe = vi.fn(() => ({ events: 0, lastEventAtMs: null }));
    try {
      const err = await withIsolatedImplDeadline(() => new Promise<string>(() => {}), 20, 9, observe, 60).catch(
        (e: unknown) => e,
      );
      expect((err as IsolatedImplTimeoutError).timeoutCause).toBe("ceiling");
      // One read when the idle timer was armed, one for the timeout message.
      expect(observe).toHaveBeenCalledTimes(2);
      await sleep(80); // past the 60ms idle window, whose timer still fires
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
    expect(observe).toHaveBeenCalledTimes(2);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect((errSpy.mock.calls[0]?.[2] as { cause: string }).cause).toBe("ceiling");
  });
});
