import { beginRecallNagSuppression, RECALL_NAG_SENTINEL } from "../ee/recall-ledger.js";
import { isInteractivePaused } from "../orchestrator/interactive-pause.js";
import { beginUnattendedTurn } from "../orchestrator/unattended-turn.js";
import type { ToolResult } from "../types/index.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";
import type { SandboxSettings } from "../utils/settings.js";
import { runVerifyOrchestration, type VerifyAgentLike } from "../verify/orchestrator.js";
import { type CollectedNestedTurn, collectNestedTurn } from "./nested-turn.js";
import {
  buildVerifyTimeoutMessage,
  envPositiveInt,
  resolveVerifyBudget,
  type VerifyBudget,
  type VerifyStageObservation,
} from "./sprint-verify-budget.js";
import type { DriverContext } from "./types.js";

/**
 * Bound the verify stage with a watchdog sized to the work it is measuring.
 *
 * `runVerifyOrchestration` can hang indefinitely with no visible signal:
 * `prepareVerifyRun` → `ensureVerifyCheckpoint` spawns the `shuru` sandbox
 * (`spawnWithProgress("shuru", …)`) which can stall, and the verify sub-agent
 * itself has no TTFB timeout. Because sprint-runner once called it as a bare
 * `await runVerifyOrchestration(agent)` with NO abortSignal and NO timeout, a
 * single hung verify BRICKED the whole /ideal run silently.
 *
 * The bound is no longer a constant. See `computeVerifyBudget` for the defect
 * that made it one and the derivation that replaced it; `opts.flowDir` is how
 * this call reaches the run's own baseline measurement. `opts.budget` lets a
 * caller (and a test) supply the budget directly.
 *
 * On timeout we abort the sub-agent, log with context (No-Silent-Catch), and
 * return an ERROR ToolResult so the sprint loop treats it as a failed verify
 * (Step 5 → verifyVerdict FAIL/ERROR → feedback-routing) instead of hanging
 * forever. The hung op may leak in the background, but the run recovers and the
 * failure is surfaced + resumable.
 *
 * Progress beats are RECORDED as well as forwarded to the debug console: they
 * are the only thing the sprint can actually observe about this stage, so they
 * are what the timeout message reports instead of a guess.
 *
 * Inside an `/ideal` run those beats also DECIDE: the budget is armed as a
 * silence window (time since the last beat) rather than as a total, so a stage
 * that is still reporting is never cut and a stage reporting nothing still is.
 * See the `silenceMode` block below.
 *
 * A blocking human card is NOT silence. `ask_user` (and the safety-override card,
 * and a council preflight card) bracket their wait with `beginInteractivePause()`
 * precisely so a watchdog re-arms instead of aborting; the per-attempt stall
 * watchdog and the turn-idle watchdog already consult `isInteractivePaused()`
 * (orchestrator.ts:2594, :3871). This one did not, and run `muc2joffe506` sprint 2
 * was cut at 14:52:34 while an `ask_user` card opened at 14:50:21.922Z sat
 * unanswered — "blocked on a human" and "died" were one observation. Both arms
 * below now re-arm while a card is open, and the pause is REPORTED so the two
 * facts stay apart in the message.
 *
 * A cut stage also no longer loses its work. `buildVerifyAgent.runTaskRequest`
 * already returns the truncated payload of a killed turn, but the timeout branch
 * resolved `output: ""` and threw it away: run `muc2joffe506` had genuinely
 * verified the Docker stack, service health and `/api/health` and `2-verify.md`
 * recorded only the timeout. After the abort the aborted work gets a bounded
 * grace to hand its partial report back, and it rides out in `output`.
 */
export async function runVerifyWithWatchdog(
  verifyAgent: VerifyAgentLike,
  runId: string,
  sprintN: number,
  opts?: { flowDir?: string; budget?: VerifyBudget },
): Promise<ToolResult> {
  const budget = opts?.budget ?? (await resolveVerifyBudget(opts?.flowDir, runId));
  const timeoutMs = budget.budgetMs;
  const controller = new AbortController();
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observation: VerifyStageObservation = {
    events: 0,
    lastEventAtMs: null,
    lastDetail: null,
    humanPauseMs: 0,
  };
  const onProgress = (detail: string) => {
    observation.events += 1;
    observation.lastEventAtMs = Date.now();
    observation.lastDetail = detail;
    if (process.env.MUONROI_DEBUG_VERIFY === "1") console.error(`[verify:sprint-${sprintN}] ${detail}`);
  };
  // Inside an `/ideal` run the SAME number bounds SILENCE instead of total
  // elapsed (user decision: no limits). This is strictly more permissive —
  // time-since-last-event is never greater than time-since-start — so no stage
  // that passes today starts failing, while a stage that is still reporting
  // progress can no longer be cut. `computeVerifyBudget`'s own doc argues an
  // idle window would have to exceed the longest single command; re-using the
  // derived budget as that window is exactly how it clears one, since the budget
  // IS a measurement of this repo's own build+test cost.
  const silenceMode = isIdealRunUnlimited();
  // Set by `fire()` BEFORE it aborts. The abort can settle the work promise in the
  // SAME tick (an aborted turn that resolves synchronously wins `Promise.race`),
  // so the race winner is not authoritative about whether the watchdog fired —
  // this is.
  let firedMessage: string | null = null;
  const timeout = new Promise<ToolResult>((resolve) => {
    const fire = () => {
      const msg = buildVerifyTimeoutMessage({
        sprintN,
        runId,
        budget,
        elapsedMs: Date.now() - startedAt,
        observation: { ...observation },
        mode: silenceMode ? "silence" : "total",
      });
      firedMessage = msg;
      // Cancel the work we are giving up on BEFORE unblocking the caller.
      controller.abort();
      console.error(`[sprint-runner] ${msg}`);
      logger.error("orchestrator", "[sprint-runner] verify watchdog fired", {
        runId,
        sprintN,
        budgetMs: timeoutMs,
        mode: silenceMode ? "silence" : "total",
        basis: budget.basis,
        baselineMs: budget.baselineMs,
        observedEvents: observation.events,
        humanPauseMs: observation.humanPauseMs ?? 0,
        message: msg,
      });
      // `output` is filled in by the salvage pass below — the caller composes the
      // final ToolResult so the aborted stage gets a chance to hand its partial
      // report back first.
      resolve({ success: false, output: "", error: `verify-timeout: ${msg}` });
    };
    // Sampled state for the human-pause gate, shared by both arms.
    // `pausedSince` is the start of the CURRENT observed pause; `lastPauseSeen` is
    // the last moment a pause was observed and doubles as the silence anchor, so
    // the window restarts from the answer rather than from a stale beat.
    let pausedSince: number | null = null;
    let lastPauseSeen: number | null = null;
    /**
     * True while a blocking card is open; accumulates the observed pause.
     *
     * ── READ THIS BEFORE ADDING A BOUND HERE ──────────────────────────────────
     *
     * (a) The budget DELIBERATELY does not run while a card is open. Both arms
     *     below re-arm instead of firing. This is the same gate the per-attempt
     *     stall watchdog (orchestrator.ts:2594) and the turn-idle watchdog
     *     (orchestrator.ts:3871) already consult, put in place by the blocking
     *     card's own `beginInteractivePause()` bracket (orchestrator.ts:4319).
     *
     * (b) THE CONSEQUENCE, accepted knowingly: an unattended run can park
     *     INDEFINITELY on a card. `ask_user` can no longer open one here (the
     *     verify turn is an unattended turn — see
     *     orchestrator/unattended-turn.ts), but safety-override and council
     *     preflight cards still can, and they should park.
     *
     * (c) THE INTENDED DETECTION IS THE HARNESS EVENT, NOT A TIMER. The card
     *     emits `askcard-open` as a `LiveEvent` (use-app-logic.tsx:3217 for
     *     ask-user, council/planner.ts:304 and council/preflight.ts:102 for the
     *     others); `tui.last_event {kind:"askcard-open"}` / `tui.wait_for` and the
     *     JSONL event log are the documented way to watch an unattended run. Note
     *     it writes NO `interaction_logs` row, so a DB poller is structurally
     *     blind to it — that blindness is what made this incident look like a hang.
     *
     * DECIDED (reviewer, on the run muc2joffe506 fix): do NOT add an auto-dismiss.
     * The cards that can still open here are approval prompts, and a safety prompt
     * that dismisses itself after N minutes converts "a human declined to approve"
     * into "nobody objected" — a silent approval is a worse failure than a visible
     * stall. If you want a bound anyway, this comment is where to start arguing,
     * and the argument has to answer that sentence first.
     */
    const humanPending = (): boolean => {
      const now = Date.now();
      if (isInteractivePaused()) {
        if (pausedSince === null) pausedSince = now;
        lastPauseSeen = now;
        return true;
      }
      if (pausedSince !== null) {
        observation.humanPauseMs = (observation.humanPauseMs ?? 0) + Math.max(0, (lastPauseSeen ?? now) - pausedSince);
        pausedSince = null;
      }
      return false;
    };
    const rearm = (fn: () => void, waitMs: number) => {
      timer = setTimeout(fn, waitMs);
      (timer as { unref?: () => void }).unref?.();
    };
    if (!silenceMode) {
      // The total arm re-arms too, and EXTENDS itself by the observed pause: time a
      // human spent deciding is not time the stage ran. `elapsedMs` in the message
      // still reports true wall clock, with the pause stated separately.
      const armTotal = () => {
        if (humanPending()) {
          rearm(armTotal, Math.min(VERIFY_PAUSE_RECHECK_MS, timeoutMs));
          return;
        }
        const waitMs = startedAt + timeoutMs + (observation.humanPauseMs ?? 0) - Date.now();
        if (waitMs <= 0) {
          fire();
          return;
        }
        rearm(armTotal, waitMs);
      };
      armTotal();
      return;
    }
    // Self-rearming silence timer, the same shape `withIsolatedImplDeadline`
    // uses: sleep until the last-seen event would age out, then re-read — if the
    // stage reported meanwhile, sleep again for the remainder. One live timer,
    // and a short poll only while a human card is actually open.
    const armIdle = () => {
      if (humanPending()) {
        rearm(armIdle, Math.min(VERIFY_PAUSE_RECHECK_MS, timeoutMs));
        return;
      }
      const anchor = Math.max(observation.lastEventAtMs ?? startedAt, lastPauseSeen ?? 0);
      const waitMs = anchor + timeoutMs - Date.now();
      if (waitMs <= 0) {
        fire();
        return;
      }
      rearm(armIdle, waitMs);
    };
    armIdle();
  });
  type Raced =
    | { kind: "work"; result: ToolResult }
    | { kind: "work-threw"; err: unknown }
    | { kind: "timeout"; result: ToolResult };
  const work: Promise<Raced> = runVerifyOrchestration(verifyAgent, {
    abortSignal: controller.signal,
    onProgress,
  }).then(
    (result): Raced => ({ kind: "work", result }),
    (err): Raced => ({ kind: "work-threw", err }),
  );
  try {
    const raced = await Promise.race<Raced>([work, timeout.then((result): Raced => ({ kind: "timeout", result }))]);
    if (firedMessage === null) {
      if (raced.kind === "work-threw") throw raced.err;
      // `timeout` can only settle via `fire()`, which sets `firedMessage` first.
      return (raced as { result: ToolResult }).result;
    }
    const salvage = await salvageAbortedVerifyOutput(work, runId, sprintN);
    return {
      success: false,
      output: salvage.output,
      error: `verify-timeout: ${firedMessage}${describeVerifySalvage(salvage)}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[sprint-runner] verify stage threw (sprint ${sprintN}, run ${runId}): ${message}`);
    return { success: false, output: "", error: `verify-error: ${message}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * How often the watchdog re-checks while a blocking human card is open.
 *
 * A pause ENDS without emitting anything the watchdog can observe, so the end has
 * to be sampled. One unref'd timer, alive only while a card is open; the silence
 * window then restarts from the last sampled pause moment, i.e. within this
 * interval of the human's answer.
 */
const VERIFY_PAUSE_RECHECK_MS = 5_000;

/**
 * How long an aborted verify stage gets to hand back its partial report.
 *
 * Bounded because an aborted turn is not guaranteed to settle at all — the
 * watchdog's own doc notes the hung op may leak in the background. Override with
 * MUONROI_SPRINT_VERIFY_SALVAGE_MS.
 *
 * DECIDED (reviewer, on the run muc2joffe506 fix): 30s stays, and a request to drop
 * it to 5s was declined. It is only ever spent on a stage that has ALREADY burned
 * its full budget (>= 600s), so the worst case is ~5% on the rare timeout path, and
 * a recovered partial report is the entire point of the salvage. If you are here to
 * shrink it, the thing to weigh is "how long does an aborted nested turn actually
 * take to unwind" — measure that, do not guess it down.
 */
function getVerifySalvageGraceMs(): number {
  return envPositiveInt("MUONROI_SPRINT_VERIFY_SALVAGE_MS", 30_000);
}

/**
 * WHY the empty case is not one case.
 *
 * An empty `output` on a timeout is byte-identical to the defect this whole change
 * fixed (run muc2joffe506 sprint 2: `sprints/2-verify.md` held the timeout text and
 * nothing else), so a silent empty salvage would read as a regression of it — and
 * "it looked the same as the old behaviour" is exactly the trap this codebase keeps
 * falling into. Each outcome therefore gets its own sentence in the artifact:
 *
 * - `partial`       the stage answered and had something. The normal good path.
 * - `empty-payload` the stage answered promptly and had produced nothing. A real,
 *                   final fact about the stage — not a salvage failure.
 * - `grace-expired` the stage never answered inside the grace and may still be
 *                   running. Says nothing about what it had produced.
 * - `rejected`      the aborted work threw instead of returning. Also not a
 *                   statement about the payload.
 */
type VerifySalvageOutcome = "partial" | "empty-payload" | "grace-expired" | "rejected";

interface VerifySalvage {
  /** Trimmed partial report, or `""` for every non-`partial` outcome. */
  output: string;
  outcome: VerifySalvageOutcome;
  /** The grace actually applied, so the message can quote the real number. */
  graceMs: number;
}

/**
 * Recover whatever the aborted verify stage had produced.
 *
 * MEASURED: run `muc2joffe506` sprint 2 had verified the Docker stack, service
 * health and `/api/health` (Phases 1-3) before it was cut, and
 * `sprints/2-verify.md` recorded nothing but the timeout text, because the
 * timeout branch resolved `output: ""`. The payload was always there —
 * `buildVerifyAgent.runTaskRequest` returns the truncated output of a killed turn
 * — the race just discarded it. Every outcome is NAMED (see `VerifySalvageOutcome`)
 * rather than collapsed into an empty string, and logged (never silently).
 */
async function salvageAbortedVerifyOutput(
  work: Promise<{ kind: string; result?: ToolResult; err?: unknown }>,
  runId: string,
  sprintN: number,
): Promise<VerifySalvage> {
  const graceMs = getVerifySalvageGraceMs();
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<null>((resolve) => {
    graceTimer = setTimeout(() => resolve(null), graceMs);
    (graceTimer as { unref?: () => void }).unref?.();
  });
  try {
    const settled = await Promise.race([work, grace]);
    if (settled === null) {
      logger.error("orchestrator", "[sprint-runner] aborted verify stage handed back no partial report in time", {
        runId,
        sprintN,
        graceMs,
      });
      return { output: "", outcome: "grace-expired", graceMs };
    }
    if (settled.kind === "work-threw") {
      const err = settled.err;
      logger.error("orchestrator", "[sprint-runner] aborted verify stage rejected instead of returning a partial", {
        runId,
        sprintN,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      return { output: "", outcome: "rejected", graceMs };
    }
    const output = (settled.result?.output ?? "").trim();
    if (output.length === 0) {
      // Distinct from `grace-expired`: the stage DID answer, and the answer was
      // empty. Logged at error level like the others because a verify stage that
      // produced no text at all before being cut is itself worth knowing.
      logger.error("orchestrator", "[sprint-runner] aborted verify stage answered with an empty payload", {
        runId,
        sprintN,
      });
      return { output: "", outcome: "empty-payload", graceMs };
    }
    return { output, outcome: "partial", graceMs };
  } catch (err) {
    logger.error("orchestrator", "[sprint-runner] salvaging the aborted verify payload failed", {
      runId,
      sprintN,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
    });
    return { output: "", outcome: "rejected", graceMs };
  } finally {
    if (graceTimer) clearTimeout(graceTimer);
  }
}

/**
 * The sentence appended to the timeout message, which is what a reader of
 * `<n>-verify.md` actually sees.
 *
 * One distinct sentence per outcome, on purpose — see `VerifySalvageOutcome`. An
 * empty payload must never be reported with wording a reader could mistake for
 * "the salvage was not attempted" or for the pre-fix behaviour.
 */
function describeVerifySalvage(salvage: VerifySalvage): string {
  const s = (ms: number) => (ms / 1000).toFixed(1);
  switch (salvage.outcome) {
    case "partial":
      return (
        `; the stage's partial report was kept (${salvage.output.length} chars) — read it as a PARTIAL verification ` +
        "(what it did establish, and what it could not run), never as a verdict"
      );
    case "empty-payload":
      return "; the stage answered the abort but had produced nothing, so there is no partial report to read";
    case "grace-expired":
      return (
        `; the stage did not hand anything back within the ${s(salvage.graceMs)}s salvage grace, so nothing could be ` +
        "recovered — it may still be running when this returned, and this says NOTHING about what it had produced"
      );
    case "rejected":
      return "; the aborted stage rejected instead of returning a partial, so nothing could be recovered (see the log)";
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Exported so the child-liveness test drives the PRODUCTION closure rather than a
 * stand-in — the standard `maintain/__tests__/maintain-verify-turn-failure.test.ts`
 * already holds itself to ("exercises the production closure … rather than a
 * stand-in"). The live path is sprint-runner.ts:1914; this changes visibility only.
 */
export function buildVerifyAgent(ctx: DriverContext, cwd: string): VerifyAgentLike {
  let sandbox: SandboxSettings = {} as SandboxSettings;
  return {
    getCwd: () => cwd,
    getSandboxSettings: () => sandbox,
    setSandboxSettings: (s: SandboxSettings) => {
      sandbox = s;
    },
    detectVerifyRecipe: async () => {
      if (ctx.detectVerifyRecipe) return ctx.detectVerifyRecipe();
      return null; // Treat as fail-closed — CB-3 will halt on sprint 1.
    },
    // ── BOTH of these used to be dropped here ─────────────────────────────────
    // `verify/orchestrator.ts:164` calls this with THREE arguments —
    // `(taskRequest, options.onProgress, options.abortSignal)` — and the
    // implementation took only `req`, so the second and third went on the floor.
    //
    // `onActivity` is the CHILD's liveness: without it the verify silence watchdog
    // had nothing from the child to measure and fell back to the parent's own
    // preparation beats, the last of which ("Running verify sub-agent") is emitted
    // immediately BEFORE the child starts — a silence window anchored there is a
    // TOTAL budget on the child wearing a silence label.
    //
    // `abortSignal` is the watchdog's CANCELLATION: `runVerifyWithWatchdog` calls
    // `controller.abort()` before it resolves, and with the signal discarded nothing
    // ever stopped the collection loop, so the abandoned child kept burning tokens
    // (measured: ~10 min and 125 further rows past the abandonment on run
    // `muc2joffe506` sprint 1). The two are one defect and are fixed together: the
    // activity half stops the watchdog firing on healthy children, which makes the
    // firings that remain far likelier to be genuinely hung ones — exactly the case
    // where the abort has to land.
    //
    // See `CollectNestedTurnOptions` for both, including why the signal is honoured
    // by unwinding the stream rather than passed down (nothing below takes one).
    runTaskRequest: async (req, onActivity, abortSignal) => {
      // If a host process loop is wired, run the verify prompt through it. Otherwise
      // return a deterministic synthetic result so the loop can still complete in tests.
      if (!ctx.processMessageFn) {
        return { success: true, output: "" } as ToolResult;
      }
      // ── The machine-read boundary ─────────────────────────────────────────
      // The loop below concatenates EVERY `content` chunk into the string that
      // `parseVerifyResult` (and then `sprints/<n>-verify.md`) reads. That
      // stream is not model text alone: the tool engine yields each PreToolUse
      // hook `additionalContext` as a `content` chunk, and the EE recall nag
      // rides in exactly there. Measured, run `mttwpmu8ee5b`: both nag lines
      // opened `sprints/1-verify.md`, inside the verdict payload.
      //
      // The boundary is declared HERE, at the one place that knows this stream
      // is machine-read, and enforced at the EMITTERS (hooks/index.ts,
      // message-processor.ts) which consult `isRecallNagSuppressed()`. It is
      // deliberately not a downstream filter: filtering leaves the feature
      // writing into a channel it has no business in, and the next notice
      // someone adds would have to be filtered all over again.
      const releaseNagSuppression = beginRecallNagSuppression();
      // ── The no-human boundary ─────────────────────────────────────────────
      // Declared at the same one place, for the same reason. This turn runs
      // through `ctx.processMessageFn`, i.e. as a normal top-level turn, so it
      // inherits the MAIN tool set — `ask_user` included, with a live handler
      // behind it (use-app-logic.tsx:3217 wires a real blocking card). Nobody is
      // watching a card opened from inside an autonomous sprint stage. Measured,
      // run `muc2joffe506` sprint 2: one `ask_user` at 14:50:21.922Z burned the
      // whole 600s silence budget, the stage was recorded `verify: "ERROR"`, and
      // the card was finally answered 10.5 hours later. The scope removes the
      // tool for the duration of this turn (registry.ts) and the prompt tells the
      // model what to do instead (buildVerifyTaskPrompt's unattended directive).
      const releaseUnattended = beginUnattendedTurn();
      let turn: CollectedNestedTurn;
      try {
        turn = await collectNestedTurn(ctx.processMessageFn(req.prompt), { onActivity, abortSignal });
      } finally {
        releaseUnattended();
        releaseNagSuppression();
      }
      const output = turn.output;
      // Tripwire, not a parser: if a nag reached the payload anyway the boundary
      // has a hole, and a silent hole is how this defect survived a whole run.
      // Checked BEFORE the failure return, so a killed turn is still inspected.
      if (output.includes(RECALL_NAG_SENTINEL)) {
        logger.error(
          "orchestrator",
          "[sprint-runner] EE recall nag reached the verify payload despite suppression — the machine-read boundary has a hole",
          { operation: "buildVerifyAgent.runTaskRequest", cwd },
        );
      }
      // A turn that was KILLED (turn watchdog at orchestrator.ts:3708-3709, a
      // provider stall, a thrown provider error) leaves a TRUNCATED payload. It
      // used to be returned as `{success:true}`, so `parseVerifyResult` scored
      // the sprint on a verify that never finished — and a partial narration
      // that already said `VERIFY_PASS` read as a green run. Reporting the
      // failure in `error` makes parseVerifyResult return ERROR (never PASS),
      // which fails the done-gate's engineering floor with `verify_FAIL`. The
      // partial output still rides along: it is the only evidence there is, and
      // the next sprint's feedback is built from it.
      if (turn.failure) {
        logger.error("orchestrator", "[sprint-runner] verify turn ended in failure — payload is truncated", {
          operation: "buildVerifyAgent.runTaskRequest",
          cwd,
          failure: turn.failure,
          outputChars: output.length,
        });
        return {
          success: false,
          output,
          error: `verify turn ended in failure: ${turn.failure}`,
        } as ToolResult;
      }
      return { success: true, output } as ToolResult;
    },
  };
}
