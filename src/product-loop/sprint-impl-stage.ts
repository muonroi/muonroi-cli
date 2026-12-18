import { logRunInteraction } from "../council/interaction-sink.js";
import { SPRINT_EXECUTION_MARKER } from "../pil/layer6-output.js";
import type { StreamChunk, ToolResult } from "../types/index.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";
import type { DriverContext } from "./types.js";

/**
 * Idle-chunk ceiling for the implementation stage (ms). Override with
 * MUONROI_SPRINT_IMPL_IDLE_MS. This is a TIME-SINCE-LAST-CHUNK budget, not a
 * total-turn cap — a legitimately long implementation streams progress the
 * whole way, so it may run for many minutes, but it must never go completely
 * silent (no chunk at all) for this long.
 */
export function getImplIdleTimeoutMs(): number {
  const raw = process.env.MUONROI_SPRINT_IMPL_IDLE_MS;
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return 4 * 60 * 1000; // 4 min of total silence → treat the impl turn as stalled
}

/**
 * Hard total-elapsed ceiling for the implementation stage (ms). Override with
 * MUONROI_SPRINT_IMPL_TOTAL_MS. Unlike the idle budget this is armed once and is
 * NOT reset by chunks, so it catches a hang that keeps the idle guard alive with
 * heartbeat/status chunks. Generous by default so a legitimately large sprint is
 * not cut short; a genuine hang still terminates within this ceiling.
 *
 * NOT armed inside an `/ideal` run (user decision: no limits) — it is a total
 * that fires on a turn which is still streaming, which is the class of cut that
 * ended run mtv9v1xu7615 on the neighbouring stage. The idle arm of the SAME
 * watchdog, `getImplIdleTimeoutMs()` (240s of no chunk at all), is untouched and
 * is what still ends a wedged turn there; `withImplIdleWatchdog` arms the total
 * only when it is finite.
 */
export function getImplTotalTimeoutMs(): number {
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  const raw = process.env.MUONROI_SPRINT_IMPL_TOTAL_MS;
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return 15 * 60 * 1000; // 15 min hard ceiling on a single impl turn
}

/**
 * SILENCE budget for the ISOLATED implementation stage (ms). Override with
 * MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS.
 *
 * Time since the child's LAST sub-agent activity notification (one fires per
 * tool call it starts) — the isolated path's equivalent of the streamed path's
 * time-to-next-chunk budget. It defaults to `getImplIdleTimeoutMs()` rather
 * than a number of its own because `withImplIdleWatchdog` has guarded the SAME
 * stage with that 4-minute window in production; the two paths differ in the
 * signal available, not in how long an implementation turn may legitimately go
 * quiet.
 *
 * Derivation, measured on run mtv9v1xu7615: 196 activity events across the 900s
 * window is a mean gap of 4.6s, and the final gap was 0.8s. 240s is ~52× that
 * mean, so a child working at anything like the observed cadence is never cut —
 * while still leaving room for one long-running tool call (a build, a test
 * suite) between notifications.
 */
export function getIsolatedImplIdleTimeoutMs(): number {
  const raw = process.env.MUONROI_SPRINT_ISOLATED_IMPL_IDLE_MS;
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return getImplIdleTimeoutMs();
}

/**
 * ABSOLUTE ceiling for the ISOLATED implementation stage (ms). Override with
 * MUONROI_SPRINT_ISOLATED_IMPL_CEILING_MS.
 *
 * An idle-only rule can never end a child that emits a tool call forever, so a
 * hard stop remains. It is NOT the wedge guard any more — the idle window above
 * catches silence ~15× sooner — it exists solely to bound a looping child.
 *
 * Derivation: run mtv9v1xu7615 was STILL emitting (last event 0.8s earlier) when
 * the old flat 900s budget cancelled it, so any ceiling at or below 900s
 * reproduces that defect by construction. That run is the only measurement of
 * how long a productive isolated stage lasts here, and it is a lower bound, not
 * a duration — so the ceiling is set 4× above it. At 240× the idle window the
 * two bounds cannot race: a silent child is always cut by the idle rule first.
 *
 * Inside an `/ideal` run there is no ceiling at all (user decision: no limits).
 * By this function's own derivation the ceiling is no longer the wedge guard —
 * "it exists solely to bound a looping child" — and a looping child is now ended
 * by signals that read what it is DOING rather than how long it has taken: the
 * failing-tool-loop guard (8 consecutive same-class tool failures,
 * `stall-watchdog.ts:299`) and `createNoProgressStopWhen()` (6 consecutive
 * repeat-only steps), which `stream-runner.ts:650` arms on the sub-agent loop
 * precisely when its step cap is non-finite — i.e. inside `/ideal`. The silence
 * rule above stays armed: `withIsolatedImplDeadline` treats a non-finite ceiling
 * as "no ceiling", NOT as "no bounds".
 */
export function getIsolatedImplCeilingMs(): number {
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  const raw = process.env.MUONROI_SPRINT_ISOLATED_IMPL_CEILING_MS;
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return 60 * 60 * 1000; // 60 min — 4× the 900s at which a working child was cut
}

/**
 * Whether the implement stage runs in an ISOLATED bounded sub-agent context
 * (ctx.runIsolatedTask) instead of the shared top-level turn (processMessageFn).
 * Default ON. Disable with MUONROI_SPRINT_ISOLATED_IMPL=0.
 *
 * The isolated path is the fix for the live ctx-overflow wedge: the flat
 * processMessageFn turn inherited the full council-debate history (~5.9M tokens
 * observed), started implementation already at ~94% context, then wedged after a
 * mid-turn compaction. A fresh child context (getSubAgentBudgetChars cap +
 * independent in-loop compaction) never inherits the debate, so it starts near
 * empty and its clutter is absorbed as one compact ToolResult.
 */
export function getSprintIsolatedImplEnabled(): boolean {
  return process.env.MUONROI_SPRINT_ISOLATED_IMPL !== "0";
}

/**
 * Pure decision: use the isolated sub-agent path for the implement stage?
 * True only when the flag is on AND the driver actually provides the bridge
 * (legacy/test drivers omit runIsolatedTask → fall back to processMessageFn).
 * Extracted for unit testing without spinning up a full runSprint.
 */
export function shouldUseIsolatedImpl(hasBridge: boolean, enabled: boolean = getSprintIsolatedImplEnabled()): boolean {
  return enabled && hasBridge;
}

/**
 * Imperative execution directive prepended to the sprint plan before it is
 * handed to the orchestrator. The raw plan synthesis is a declarative design
 * document; without this prefix the impl turn narrates it back instead of
 * applying edits. Exported for test assertion. @internal
 */
export const IMPL_EXECUTION_DIRECTIVE =
  `${SPRINT_EXECUTION_MARKER}\n\n` +
  "You are the sprint IMPLEMENTER. EXECUTE the sprint plan below as an implementation task. Make the " +
  "actual code changes NOW using your file-edit tools — read the target files, then edit/write them to " +
  "apply every action item. Do NOT merely restate, summarize, or re-plan the design; apply the edits to " +
  "the repository. Run the plan's own verification commands where given. Before you finish, self-verify " +
  "as a reviewer would: confirm every target file named in the plan actually exists on disk with the " +
  "intended change — do not stop with action items unaddressed. Stop only when the action items are " +
  "implemented.\n\n" +
  "--- SPRINT PLAN TO IMPLEMENT ---\n\n";

/**
 * Wrap the implementation `processMessageFn` stream with an idle-chunk watchdog.
 *
 * Root cause it addresses (observed live 2026-07-08, /ideal resume of the
 * flow-core migration): the implementation stage delegates to the host
 * orchestrator turn via `ctx.processMessageFn(implPrompt)` and consumes it with
 * `for await (const chunk of implGen)`. The orchestrator turn finished its final
 * LLM response cleanly (finishReason "stop", text-only) but the generator then
 * suspended post-finish and never completed — the `for await` blocked for 17+
 * minutes with NO chunk, NO phaseDone, NO advance to Verify, NO error. Because
 * the LLM STREAM had already finished, the orchestrator's mid-stream
 * time-to-next-chunk stall-watchdog does not fire — the hang is on the JS side
 * after the stream terminator.
 *
 * TWO complementary guards (a single idle guard was observed live to be
 * defeated: the impl created 2 files then emitted only non-progress heartbeat
 * chunks for 9+ min, resetting a per-chunk idle timer without ever completing):
 *   - `idleMs` — resets on every yielded chunk; catches a TOTALLY silent stall
 *     (the post-finish hang above, zero chunks) quickly.
 *   - `totalMs` — armed ONCE at entry, NOT reset by chunks; a hard ceiling that
 *     fires even when heartbeat/status chunks keep the idle guard alive while no
 *     real progress is made.
 * Either firing throws so the caller's existing try/catch converts the wedge
 * into a visible phaseError (the sprint then surfaces + can recover), exactly
 * like `runVerifyWithWatchdog` does for the verify stage. The suspended
 * orchestrator promise may leak in the background, but the run recovers.
 */
export async function* withImplIdleWatchdog(
  gen: AsyncGenerator<StreamChunk, void, unknown>,
  idleMs: number,
  sprintN: number,
  totalMs: number = getImplTotalTimeoutMs(),
): AsyncGenerator<StreamChunk, void, unknown> {
  const it = gen[Symbol.asyncIterator]();
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  // A non-finite (or non-positive) ceiling means "no total guard" — the state an
  // `/ideal` run is in, where a turn that is still streaming must never be cut.
  // The idle arm below is unaffected, so the stage is never left unbounded.
  const totalArmed = Number.isFinite(totalMs) && totalMs > 0;
  const total = totalArmed
    ? new Promise<never>((_, reject) => {
        totalTimer = setTimeout(() => {
          reject(
            new Error(
              `implementation stage exceeded ${Math.round(totalMs / 1000)}s total watchdog and was ` +
                `treated as stalled (sprint ${sprintN}) — the orchestrator turn never completed ` +
                `(likely hung after its final response while emitting only heartbeat chunks)`,
            ),
          );
        }, totalMs);
      })
    : null;
  try {
    while (true) {
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        idleTimer = setTimeout(() => {
          reject(
            new Error(
              `implementation stage produced no output for ${Math.round(idleMs / 1000)}s and was ` +
                `treated as stalled (sprint ${sprintN}) — the orchestrator turn hung post-finish ` +
                `(finished its LLM response but the generator never completed)`,
            ),
          );
        }, idleMs);
      });
      let res: IteratorResult<StreamChunk, void>;
      const racers: Array<Promise<IteratorResult<StreamChunk, void>>> = [it.next(), idle];
      if (total) racers.push(total);
      try {
        res = await Promise.race(racers);
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
      if (res.done) return;
      yield res.value;
    }
  } finally {
    if (totalTimer) clearTimeout(totalTimer);
  }
}

/**
 * Wall-clock deadline for the ISOLATED implementation path.
 *
 * The isolated path (`ctx.runIsolatedTask`) returns a single Promise, not a
 * stream, so `withImplIdleWatchdog` (which guards the streamed non-isolated
 * path) cannot wrap it. Its only protection was the sub-agent's INTERNAL
 * per-chunk stall-watchdog — which does NOT fire once the sub-agent's LLM stream
 * has finished but its orchestrator turn hangs on the JS side afterwards (the
 * exact "wrote N files then went silent" wedge documented on
 * `withImplIdleWatchdog`). Observed live 2026-07-12 (run mrhc43f0fb9b): the
 * isolated impl wrote 2 files, emitted its final `llm-done`, then wedged for 30+
 * min with zero events and an idle process — because this `await` had no outer
 * ceiling.
 *
 * This races the isolated task against a hard total-elapsed deadline. On
 * timeout it ABORTS the child and rejects, so the caller's existing try/catch
 * converts the wedge into a visible phaseError (the sprint surfaces + can
 * recover), mirroring what `withImplIdleWatchdog` / `runVerifyWithWatchdog` do
 * for the other stages. `totalMs <= 0` disables the deadline.
 */
/**
 * Extract why an isolated implementation task failed, from its ToolResult.
 *
 * `output` is checked because StreamRunner reports EVERY sub-agent failure
 * there — "Task failed: …" (stream-runner.ts:1061), "[Cancelled]" (:982), a
 * provider stall (:988), an unknown-agent message (:265) — and never assigns
 * `error`; grep stream-runner.ts for `error:` and there are no hits. Reading
 * `error` alone made `result.error?.trim()` permanently undefined, so every
 * distinct failure collapsed into the contentless fallback and two /ideal runs
 * halted 1s into implementation with the cause already erased.
 *
 * `error` still wins when a caller does populate it — ToolResult declares the
 * field, so a future non-StreamRunner producer may be more specific.
 */
export function resolveImplFailureReason(result: { output?: string; error?: string }): string {
  return result.error?.trim() || result.output?.trim() || "isolated implementation task failed";
}

/**
 * Persist an implementation-stage failure to `interaction_logs`.
 *
 * The implementation stage is where /ideal either ships code or does not, so its
 * exception is the single most valuable line in a post-mortem — yet run
 * mrn9yfle9801 halted with only `halt_card_open {trigger:"loop_throw"}` on
 * record and the message itself unrecoverable: stderr belongs to the TUI child
 * (the harness never captures it) and the council path writes no `messages`
 * rows. `elapsedMs` is what separates the two indistinguishable causes — an
 * immediate `!result.success` from a `withIsolatedImplDeadline` watchdog trip.
 *
 * Never throws: a broken audit trail must not take down the sprint it is
 * describing.
 */
export function logSprintImplError(
  ctx: DriverContext,
  info: {
    sprintN: number;
    message: string;
    stack?: string;
    implModelId?: string;
    elapsedMs: number;
    isolated: boolean;
    /**
     * Which isolated-impl bound fired, when the failure was a deadline. Kept as
     * its own column rather than left to prose because "went quiet" and "was
     * still emitting at the ceiling" are the two diagnoses a post-mortem has to
     * separate, and run mtv9v1xu7615 showed that a single blended sentence sends
     * the reader down the wrong one.
     */
    timeoutCause?: IsolatedImplTimeoutCause;
  },
): void {
  try {
    logRunInteraction({ sessionId: ctx.sessionId, runId: ctx.runId }, "council", {
      eventSubtype: "sprint_impl_error",
      ...(info.implModelId ? { model: info.implModelId } : {}),
      durationMs: info.elapsedMs,
      data: {
        runId: ctx.runId,
        sprintN: info.sprintN,
        isolated: info.isolated,
        timeoutCause: info.timeoutCause ?? null,
        message: info.message.slice(0, 2000),
        stack: info.stack,
      },
    });
  } catch (err) {
    console.error(
      `[sprint-runner] failed to persist implementation error (sprint ${info.sprintN}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * What the deadline ACTUALLY observed about the isolated turn, as of the moment
 * it fired. Populated from the sub-agent's own per-tool activity callback — the
 * only signal the sprint has about the child — so the timeout message can state
 * facts instead of a narrative.
 */
export interface IsolatedImplObservation {
  /** Sub-agent activity notifications seen (one per tool call it started). */
  events: number;
  /** `Date.now()` of the most recent one, or null when none ever arrived. */
  lastEventAtMs: number | null;
}

/**
 * The isolated-impl timeout message.
 *
 * It reports ONLY what was measured. The previous text asserted, on every
 * timeout, that the turn "never completed (hung on the JS side after its final
 * response; the isolated path has no per-chunk stall guard)". Both halves were
 * false for the 2026-09 degenerate run — the sub-agent was emitting a tool call
 * roughly every 6s when the deadline fired, and a per-chunk stall guard does
 * exist (`stream-runner.ts` arms `createStallWatchdog` with an any-chunk timer
 * AND a no-forward-progress timer). That hardcoded narrative was a diagnosis
 * carried over from a DIFFERENT incident (run mrhc43f0fb9b) and it cost a later
 * investigation an entire hypothesis. Never restate a cause here.
 *
 * `cause` extends that rule rather than bending it: it is not a diagnosis, it
 * names WHICH measured bound fired. "Went quiet for 240s" and "was still
 * emitting at the 3600s ceiling" are different observations that call for
 * different next steps, and run mtv9v1xu7615 proved they must not share a
 * sentence — its message said "exceeded 900s total watchdog" while also
 * reporting the child was emitting 0.8s earlier, and reconciling those two
 * halves is the whole investigation. Defaults to `"ceiling"` so a caller that
 * predates the idle rule reads exactly as it did before.
 */
export type IsolatedImplTimeoutCause = "idle" | "ceiling";

export function buildIsolatedImplTimeoutMessage(args: {
  sprintN: number;
  totalMs: number;
  elapsedMs: number;
  observation?: IsolatedImplObservation;
  firedAtMs?: number;
  cause?: IsolatedImplTimeoutCause;
  /** The silence budget in force, when one was armed. */
  idleMs?: number;
}): string {
  const { sprintN, totalMs, elapsedMs, observation, idleMs } = args;
  const cause: IsolatedImplTimeoutCause = args.cause ?? "ceiling";
  const firedAt = args.firedAtMs ?? Date.now();
  // A non-finite ceiling means none was armed (an `/ideal` run) — say so rather
  // than printing "Infinitys", which reads as a bug in the watchdog.
  const hasCeiling = Number.isFinite(totalMs);
  const ceilingS = Math.round(totalMs / 1000);
  const parts: string[] =
    cause === "idle"
      ? [
          `isolated implementation stage saw no sub-agent activity for ${Math.round((idleMs ?? 0) / 1000)}s ` +
            `(sprint ${sprintN}) and was CANCELLED after ${(elapsedMs / 1000).toFixed(1)}s`,
          hasCeiling
            ? `the ${ceilingS}s absolute ceiling was NOT reached — this was the SILENCE budget`
            : "no absolute ceiling was armed — the SILENCE budget is the only bound on this stage",
        ]
      : [
          `isolated implementation stage exceeded ${ceilingS}s total watchdog (sprint ${sprintN}) ` +
            `and was CANCELLED after ${(elapsedMs / 1000).toFixed(1)}s`,
          idleMs
            ? `this was the ABSOLUTE ceiling, not the ${Math.round(idleMs / 1000)}s silence budget — ` +
              "the child was inside its silence budget when it was cut"
            : "this was the ABSOLUTE ceiling",
        ];
  if (!observation) {
    parts.push("no sub-agent activity was instrumented for this call, so nothing further was observed");
  } else if (observation.events === 0 || observation.lastEventAtMs === null) {
    parts.push("observed 0 sub-agent activity events — nothing was seen streaming from the child");
  } else {
    const sinceLastMs = Math.max(0, firedAt - observation.lastEventAtMs);
    parts.push(
      `observed ${observation.events} sub-agent activity event(s), the last one ` +
        `${(sinceLastMs / 1000).toFixed(1)}s before the deadline ` +
        `(at ${new Date(observation.lastEventAtMs).toISOString()}) — ` +
        `${sinceLastMs < 60_000 ? "the child was still emitting when it was cancelled" : "the child had gone quiet"}`,
    );
  }
  parts.push("cause not diagnosed — only the observations above were measured");
  return parts.join("; ");
}

/**
 * The rejection a fired isolated-impl deadline throws. Carries WHICH bound
 * fired as a field so a consumer can branch on it without regexing prose —
 * `runSprint` persists it alongside the message.
 */
export class IsolatedImplTimeoutError extends Error {
  readonly timeoutCause: IsolatedImplTimeoutCause;
  constructor(message: string, timeoutCause: IsolatedImplTimeoutCause) {
    super(message);
    this.name = "IsolatedImplTimeoutError";
    this.timeoutCause = timeoutCause;
  }
}

/**
 * Bound an isolated sub-agent task by SILENCE, with an absolute ceiling behind
 * it — **and cancel the child when either fires**.
 *
 * Previously this was a bare `Promise.race` over an already-started promise,
 * with no `AbortSignal` anywhere: losing the race abandoned the child, which
 * kept running. Measured on the 2026-09 degenerate run — the watchdog threw at
 * 11:13:44 and the sub-agent carried on to 11:17:24, another 220s and 32 steps,
 * accounting for 29.8% of the whole run's recorded spend AFTER the run had been
 * declared dead. This repo already knew the failure mode: `llm-deadline.ts:105`
 * logs "abandoned call rejected after the race settled".
 *
 * So `run` is a FACTORY that receives the signal: the deadline aborts it before
 * rejecting, and the abandoned promise's late rejection is observed and logged
 * (never left to escape as an unattributable unhandled rejection).
 * `totalMs <= 0` disables BOTH bounds but still supplies a (never-aborted)
 * signal, so the call site's wiring is identical in both modes.
 *
 * WHY IT IS NO LONGER A FLAT BUDGET. Run mtv9v1xu7615 ended
 * `outcome:"threw" sprintsRun:0`, reason: "…exceeded 900s total watchdog
 * (sprint 3) and was CANCELLED after 900.0s; observed 196 sub-agent activity
 * event(s), the last one 0.8s before the deadline". 196 events across 900s is a
 * mean gap of 4.6s: the child was working, and it was writing the analyzer unit
 * tests the previous sprint had failed its engineering floor for
 * (`zero_coverage`) — 428 lines / 28 `[Fact]` tests were on disk afterwards. A
 * flat wall clock cannot tell that apart from a wedge, and here it cut the one
 * sprint that was unblocking the run.
 *
 * The signal to tell them apart was already being collected: the sub-agent's
 * per-tool `onActivity` callback fed `observation`, and `observation` was used
 * ONLY to phrase the error message. It now decides. `idleMs` is measured from
 * the LAST observed activity (re-armed each time the child is seen alive), so
 * this is the same principle `withImplIdleWatchdog` applies to the streamed
 * path's time-to-next-chunk — the isolated path cannot wrap a stream, but it
 * has an equivalent signal.
 *
 * The ceiling stays because an idle rule alone can never end a child that emits
 * a tool call forever in a loop. It is not the wedge guard any more: the
 * mrhc43f0fb9b wedge (2 files written, final `llm-done`, then 30+ min of
 * silence with an idle process) starts its silence immediately, so `idleMs`
 * ends it in ~4 min instead of at the ceiling.
 *
 * NO ACTIVITY SIGNAL (`observe` omitted): the idle rule is not armed and the
 * behaviour degrades to exactly the pre-existing flat `totalMs` budget. With no
 * observations every instant is indistinguishable from silence, so an idle rule
 * would either fire immediately or never; and dropping the bound altogether
 * would reinstate the wedge this function exists for. The one production call
 * site (`runIsolatedImplWithDeadline`) always wires it — this arm is for
 * legacy/test callers.
 *
 * THREE `totalMs` MODES, and the difference between the last two matters:
 *   - finite, > 0  → ceiling armed, silence rule armed (normal).
 *   - non-finite   → NO ceiling, silence rule still armed. This is what an
 *     `/ideal` run passes: no wall clock may cut work that is still running,
 *     but the stage keeps a liveness bound.
 *   - <= 0 / NaN   → BOTH bounds off (the pre-existing explicit opt-out).
 */
export async function withIsolatedImplDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  totalMs: number,
  sprintN: number,
  observe?: () => IsolatedImplObservation,
  idleMs?: number,
): Promise<T> {
  const controller = new AbortController();
  const startedAt = Date.now();
  // `totalMs <= 0` (or NaN) keeps its pre-existing meaning: disable BOTH bounds.
  if (!(totalMs > 0)) return run(controller.signal);
  // A non-finite `totalMs` means NO ABSOLUTE CEILING while the silence rule
  // stays armed — the shape an `/ideal` run asks for. It must be distinct from
  // the opt-out above: dropping the idle rule too would leave the stage with no
  // liveness signal at all, which is a worse failure than the ceiling (it hangs
  // silently and forever — the mrhc43f0fb9b wedge this function exists for).
  const ceilingArmed = Number.isFinite(totalMs);

  const idleArmed = !!observe && Number.isFinite(idleMs) && (idleMs as number) > 0;
  const idleBudget = idleArmed ? (idleMs as number) : 0;
  // Nothing left to arm. Report it rather than returning a bound-looking call
  // that silently has none — production always wires `observe` + `idleMs`
  // (`runIsolatedImplWithDeadline`), so reaching this is a call-site defect.
  if (!ceilingArmed && !idleArmed) {
    logger.warn("orchestrator", "[sprint-runner] isolated impl task is UNBOUNDED: no ceiling and no activity signal", {
      sprintN,
      totalMs,
      idleMs: idleMs ?? null,
      hasObserver: !!observe,
    });
    return run(controller.signal);
  }

  let settled = false;
  let deadlineFired = false;
  let timeoutMessage = "";
  let firedCause: IsolatedImplTimeoutCause = "ceiling";

  const work = run(controller.signal).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (settled) {
      // The race already resolved — nobody is awaiting this. Log with context
      // (No-Silent-Catch: reported, just not rethrown into a dead race).
      logger.error("orchestrator", "[sprint-runner] cancelled isolated impl task rejected after the deadline race", {
        sprintN,
        totalMs,
        error: msg,
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3).join(" | ") : undefined,
      });
      return undefined as T;
    }
    // Our own cancellation surfaced first — report the deadline, not the abort.
    if (deadlineFired) throw new IsolatedImplTimeoutError(timeoutMessage, firedCause);
    throw err;
  });

  let ceilingTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTimers = () => {
    if (ceilingTimer) clearTimeout(ceilingTimer);
    if (idleTimer) clearTimeout(idleTimer);
  };

  const deadline = new Promise<never>((_, reject) => {
    const fire = (cause: IsolatedImplTimeoutCause) => {
      if (deadlineFired) return;
      deadlineFired = true;
      firedCause = cause;
      clearTimers();
      timeoutMessage = buildIsolatedImplTimeoutMessage({
        sprintN,
        totalMs,
        elapsedMs: Date.now() - startedAt,
        observation: observe?.(),
        cause,
        ...(idleArmed ? { idleMs: idleBudget } : {}),
      });
      // Cancel the work we are giving up on BEFORE unblocking the caller.
      controller.abort(new DOMException(timeoutMessage, "TimeoutError"));
      logger.error("orchestrator", "[sprint-runner] isolated impl deadline fired — child cancelled", {
        sprintN,
        cause,
        totalMs,
        idleMs: idleArmed ? idleBudget : null,
        message: timeoutMessage,
      });
      reject(new IsolatedImplTimeoutError(timeoutMessage, cause));
    };

    if (ceilingArmed) {
      ceilingTimer = setTimeout(() => fire("ceiling"), totalMs);
      (ceilingTimer as { unref?: () => void }).unref?.();
    }

    if (!idleArmed) return;
    // Self-rearming silence timer. `observe` is a PULL snapshot (the child
    // pushes nothing to us), so instead of polling we sleep until the moment
    // the current last-seen event would age out, then re-read: if the child
    // emitted meanwhile, `lastEventAtMs` has moved and we sleep again for the
    // remainder. Exact to the millisecond, one live timer, no polling cost.
    const armIdle = () => {
      if (deadlineFired || settled) return;
      const lastSeen = observe?.().lastEventAtMs ?? startedAt;
      const waitMs = lastSeen + idleBudget - Date.now();
      if (waitMs <= 0) {
        fire("idle");
        return;
      }
      idleTimer = setTimeout(armIdle, waitMs);
      (idleTimer as { unref?: () => void }).unref?.();
    };
    armIdle();
  });

  try {
    return await Promise.race([work, deadline]);
  } finally {
    settled = true;
    clearTimers();
  }
}

/**
 * The REAL isolated-implementation invocation, extracted so the
 * deadline → `abortSignal` wiring is exercised by tests at the call site
 * itself rather than only on the helper.
 *
 * This repo has twice shipped a helper whose unit test passed while the
 * production call site passed nothing into it. `runSprint` calls exactly this
 * function, so a test that asserts `runIsolatedTask` receives
 * `withIsolatedImplDeadline`'s signal cannot pass while the call site is
 * unwired. @testonly-seam (the export exists so the wiring is pinnable).
 */
export async function runIsolatedImplWithDeadline(args: {
  runIsolatedTask: NonNullable<DriverContext["runIsolatedTask"]>;
  request: import("../types/index.js").TaskRequest;
  /** Absolute ceiling — `getIsolatedImplCeilingMs()` in production. */
  totalMs: number;
  sprintN: number;
  /** Silence budget — `getIsolatedImplIdleTimeoutMs()` in production. */
  idleMs?: number;
}): Promise<ToolResult> {
  const observation: IsolatedImplObservation = { events: 0, lastEventAtMs: null };
  return withIsolatedImplDeadline(
    (signal) =>
      args.runIsolatedTask(args.request, {
        abortSignal: signal,
        onActivity: () => {
          observation.events += 1;
          observation.lastEventAtMs = Date.now();
        },
      }),
    args.totalMs,
    args.sprintN,
    () => ({ ...observation }),
    args.idleMs,
  );
}
