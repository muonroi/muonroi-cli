/**
 * detached-slash-interrupt.test.ts — regression for P0-4.
 *
 * `interruptActiveRun` (src/ui/app-logic/turn/interrupt.ts) bails on
 * `if (!isProcessingRef.current) return false;` before it ever reaches
 * `agent.abort()`. Slash commands that own a long-running turn are dispatched
 * through a DETACHED `dispatchSlash(...).then(...)` promise, so the submit
 * handler returns — and its `.finally()` resets `isProcessing` — before the
 * branch body runs. A branch that does not RE-ARM the ref is therefore
 * uncancellable: Escape is swallowed with no abort and no feedback.
 *
 * `/council` hit this and fixed it in place. `/ideal` (`__PRODUCT_LOOP__`) had
 * the identical shape and never re-armed, so Escape during a live — or wedged —
 * `/ideal` turn did nothing (measured 2026-09-03: no toast, no `sprint-halt`).
 *
 * A full E2E is impractical: reproducing it needs a live multi-minute
 * `/ideal` run against a real provider, and `use-app-logic.tsx` is a single
 * ~9k-line React hook with no seam to drive the branch in isolation. This is a
 * build-time structural guard instead — the same technique
 * `src/pil/__tests__/renderer-coverage.test.ts` already uses for a UI invariant
 * that no unit test can reach. It pins the ordering that makes Escape work:
 * re-arm BEFORE the generator, release in the `finally`.
 *
 * NOTE: no compiler check covers this ordering (it is runtime behaviour, not
 * types). This test is the only thing that does.
 */

import { describe, expect, it, vi } from "vitest";
import { type CouncilRunCtx, runCouncilFlow } from "../app-logic/flows/council-run.js";
import { type IdealRunCtx, runIdealFlow } from "../app-logic/flows/ideal-run.js";
import { type InterruptCtx, interruptActiveTurn } from "../app-logic/turn/interrupt.js";

describe("Escape must reach abort() for detached slash runs (P0-4)", () => {
  it("interruptActiveRun still bails on !isProcessingRef — the reason re-arming matters", () => {
    // If this guard is ever removed the branch assertions below stop being
    // load-bearing; fail loudly rather than silently passing forever.
    const abort = vi.fn();
    const ctx = (processing: boolean) =>
      ({
        modalKeyboardOwnerRef: { current: null },
        showSlashMenuRef: { current: false },
        councilSteerModeRef: { current: false },
        btwStateRef: { current: null },
        pendingCouncilQuestionRef: { current: null },
        preflightCardStateRef: { current: null },
        isProcessingRef: { current: processing },
        queuedMessagesRef: { current: [] },
        interruptedRunIdRef: { current: null },
        activeRunIdRef: { current: 1 },
        activeTurnRef: { current: null },
        agent: { abort, isIdealAutopilotRunning: () => false },
        clearLiveTurnUi: vi.fn(),
      }) as unknown as InterruptCtx;
    expect(interruptActiveTurn(undefined, ctx(false))).toBe(false);
    expect(abort).not.toHaveBeenCalled();
    expect(interruptActiveTurn(undefined, ctx(true))).toBe(true);
    expect(abort).toHaveBeenCalledOnce();
  });
});

/** A ctx where every binding the flow does not care about is a spy (refs hold null). */
function proxyCtx<T extends object>(over: Record<string, unknown>): T {
  const cache = new Map<string, unknown>(Object.entries(over));
  return new Proxy({} as T, {
    get(_t, prop: string) {
      if (!cache.has(prop)) cache.set(prop, prop.endsWith("Ref") ? { current: null } : vi.fn());
      return cache.get(prop);
    },
  });
}

describe("/council (__COUNCIL__) — app-logic/flows/council-run.ts, run for real", () => {
  it("re-arms isProcessingRef before the council generator runs and releases it in the finally", async () => {
    const isProcessingRef = { current: false };
    const seenWhileRunning: boolean[] = [];
    const finishTurnProcessing = vi.fn(() => {
      isProcessingRef.current = false;
    });
    const agent = {
      // biome-ignore lint/correctness/useYield: the run only needs to observe the ref, then end
      runCouncilV2: vi.fn(async function* () {
        seenWhileRunning.push(isProcessingRef.current);
      }),
    };
    const ctx = proxyCtx<CouncilRunCtx>({
      agent,
      isProcessingRef,
      councilDoneAtRef: { current: new Map() },
      finishTurnProcessing,
      makeLoopAppender: () => ({ push: vi.fn(), finish: vi.fn(), dispose: vi.fn() }),
    });
    await runCouncilFlow("__COUNCIL__\n3\nShould we ship?", ctx);
    expect(agent.runCouncilV2).toHaveBeenCalledWith("Should we ship?");
    // armed (ref AND the state that drives the "esc to interrupt" affordance) before the generator ran
    expect(seenWhileRunning).toEqual([true]);
    expect(ctx.setIsProcessing).toHaveBeenCalledWith(true);
    // released in the finally through finishTurnProcessing (which also drains the follow-up queue)
    expect(finishTurnProcessing).toHaveBeenCalledOnce();
    expect(isProcessingRef.current).toBe(false);
  });
});

describe("/ideal (__PRODUCT_LOOP__) — app-logic/flows/ideal-run.ts, run for real", () => {
  it("re-arms isProcessingRef before the product loop runs and releases it in the finally", async () => {
    const isProcessingRef = { current: false };
    const seenWhileRunning: boolean[] = [];
    const finishTurnProcessing = vi.fn(() => {
      isProcessingRef.current = false;
    });
    const agent = {
      // biome-ignore lint/correctness/useYield: the run only needs to observe the ref, then end
      runProductLoopV1: vi.fn(async function* () {
        seenWhileRunning.push(isProcessingRef.current);
      }),
    };
    const autopilotStep = vi.fn();
    const ctx = proxyCtx<IdealRunCtx>({
      agent,
      isProcessingRef,
      councilDoneAtRef: { current: new Map() },
      idealAutopilotStepRef: { current: autopilotStep },
      lastIdealIdeaRef: { current: "" },
      originalIdealPromptRef: { current: null },
      lastProductSprintNRef: { current: null },
      finishTurnProcessing,
      makeLoopAppender: () => ({ push: vi.fn(), finish: vi.fn(), dispose: vi.fn() }),
    });
    await runIdealFlow(`__PRODUCT_LOOP__\n${JSON.stringify({ subcommand: "start", idea: "a todo app" })}`, ctx);
    expect(agent.runProductLoopV1).toHaveBeenCalledWith({ subcommand: "start", idea: "a todo app" });
    expect(seenWhileRunning).toEqual([true]);
    expect(ctx.setIsProcessing).toHaveBeenCalledWith(true);
    expect(finishTurnProcessing).toHaveBeenCalledOnce();
    expect(isProcessingRef.current).toBe(false);
    // `/ideal start` ran one turn of the run: the host autopilot decides about the next
    expect(autopilotStep).toHaveBeenCalledOnce();
  });
});
