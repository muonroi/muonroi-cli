/**
 * Council-driven flows of an Agent (moved from orchestrator.ts, Agent split phase 2):
 * the `/council` v2 run and the `/ideal` product loop.
 *
 * The public `Agent.runCouncilV2` / `Agent.runProductLoopV1` wrappers keep
 * `withTurnLogging(this, ...)` and delegate through `yield*`, so `return()` /
 * `throw()` from the consumer still reach these generators and their `finally`
 * blocks (which release the abort controller and pending council waits).
 * `CouncilFlowHost` is a late-bound view of the Agent built on every call: its
 * fields are accessors (`abortController` and `_activeRunId` are writable) and its
 * methods are closures over the Agent, so a spy on `agent.processMessage` /
 * `agent.runTaskRequest` / `agent.startCouncil` is still seen.
 */

import type { ModelMessage } from "ai";
import type { CouncilToolEvidenceSink } from "../council/types.js";
import { createRun, getActiveRunId, setActiveRunId } from "../flow/run-manager.js";
import { runAnchoredStateRoot } from "../flow/run-root.js";
import { ensureFlowDir } from "../flow/scaffold.js";
import type { BashTool } from "../tools/bash";
import type {
  AgentMode,
  SessionInfo,
  StreamChunk,
  SubagentStatus,
  TaskRequest,
  ToolResult,
  VerifyRecipe,
} from "../types/index";
import { scopeGeneratorToIdealRun } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";
import { isContextRailEnabled, isIdealConversationHandoffEnabled } from "../workflow/flags.js";
import type { ProcessMessageObserver } from "./agent-options";
import type { ConversationState } from "./conversation-state.js";
import { getCouncilContinuationWatchdogMs } from "./council-continuation-budget.js";
import type { CouncilManager } from "./council-manager.js";
import { readHeadCommit } from "./deliverable-gate.js";
import type { IdealAutopilotHost } from "./ideal-autopilot-host.js";
import type { IdealCoordinationRun } from "./ideal-coordination.js";
import { isInteractivePaused } from "./interactive-pause.js";
import type { ExecutionRole } from "./orchestration-policy.js";
import { isToolActivityLive } from "./tool-activity.js";
import { combineAbortSignals } from "./tool-utils";
import { hasTurnProgressSince } from "./turn-progress.js";

/** The runCouncilV2 options the flow reads (mirrors `Agent.runCouncilV2`'s parameter). */
export interface RunCouncilV2FlowOptions {
  skipClarification?: boolean;
  infrastructure?: boolean;
  observer?: ProcessMessageObserver;
  userModelMessage?: ModelMessage;
  suppressPreDebateCards?: boolean;
  suppressPostDebate?: boolean;
  returnOnly?: boolean;
  externalTopic?: boolean;
  skipPil?: boolean;
  synthesisOutputContract?: string;
  outputLanguage?: string;
  languagePolicy?: "fixed";
  planAuthorModelId?: string;
  onCouncilToolResult?: CouncilToolEvidenceSink;
  onCouncilRecord?: import("../council/index.js").RunCouncilOptions["onCouncilRecord"];
  abortSignal?: AbortSignal;
}

export interface CouncilFlowHost {
  abortController: AbortController | null;
  _activeRunId: string | null;
  readonly executionRole: ExecutionRole;
  readonly bash: BashTool;
  readonly mode: AgentMode;
  readonly session: SessionInfo | null;
  readonly modelId: string;
  readonly conversation: ConversationState;
  readonly councilManager: CouncilManager;
  _initOAuthProvider(): Promise<void>;
  startCouncil(input: { topic: string; reason: string; context: string; outputContract: string }): Promise<ToolResult>;
  getPromptCacheSessionId(): string | undefined;
  processMessage(
    userMessage: string,
    observer?: ProcessMessageObserver,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
    turnOptions?: { internalActivity?: boolean; autopilotContinuation?: boolean; idealAutopilotOwner?: boolean },
  ): AsyncGenerator<StreamChunk, void, unknown>;
  runTaskRequest(
    request: TaskRequest,
    onActivity?: (detail: string) => void,
    abortSignal?: AbortSignal,
  ): Promise<ToolResult>;
  emitSubagentStatus(status: SubagentStatus | null): void;
  appendCompletedTurn(userMessage: ModelMessage, newMessages: ModelMessage[]): void;
}

export async function* runCouncilV2Flow(
  host: CouncilFlowHost,
  topic: string,
  options?: RunCouncilV2FlowOptions,
): AsyncGenerator<StreamChunk, void, unknown> {
  // Detached councils enter here without processMessage's auth initialization:
  // without this, the constructor's API-key factory served the leader's
  // panel_select / evaluate / plan_debate (live probes: credit_balance_exhausted,
  // "Incorrect API key provided: oauth"). Idempotent for in-process callers.
  await host._initOAuthProvider();
  if (host.executionRole === "orchestrator" && !options?.infrastructure) {
    const receipt = await host.startCouncil({
      topic,
      reason: "User requested council",
      context: "",
      outputContract:
        options?.synthesisOutputContract ??
        "Return advice, unresolved questions, evidence and limitations. Do not implement or accept work.",
    });
    yield {
      type: receipt.success ? "content" : "error",
      content: receipt.output ?? receipt.error ?? "Council launch failed.",
    };
    yield { type: "done", content: "" };
    return;
  }
  const { runCouncil, buildNeutralPostCouncilContinuation, extractReadableSynthesis } = await import(
    "../council/index.js"
  );
  const { createCouncilLLM } = await import("../council/llm.js");
  const councilStats = { calls: 0, startMs: Date.now(), phases: [] as Array<{ name: string; durationMs: number }> };
  const llm = createCouncilLLM(
    host.bash,
    host.mode,
    host.session?.id,
    councilStats,
    options?.onCouncilToolResult,
    host.getPromptCacheSessionId(),
  );

  const processMessageFn = (message: string) => host.processMessage(message, options?.observer);

  // Ensure a turn-scoped AbortController exists so Esc → agent.abort() →
  // host.abortController.abort() actually cancels the council. Two entry points
  // reach here: the auto-council path runs INSIDE processMessage, which already
  // set host.abortController; the /council SLASH path calls runCouncilV2
  // directly with NONE set — so before this guard, pressing Esc during an
  // explicit /council run was a no-op (abort() hit a null controller) and the
  // multi-minute debate ran to completion regardless. Create one when absent
  // so the user-abort signal threads into every council generate/debate/
  // research call for BOTH entry points. Only tear down a controller we own.
  const ownsController = !host.abortController;
  if (ownsController) {
    host.abortController = new AbortController();
  }
  const controllerSignal = host.abortController?.signal;
  const signal = combineAbortSignals(controllerSignal, options?.abortSignal);

  // B1: Resolve a run directory so runCouncil persists decisions.lock.md after
  // synthesis. The auto-council/sprint paths get a runDir from their own flow
  // wiring, but the explicit /council SLASH path never did — so its outcome was
  // never written to disk (no audit trail, nothing for a later /ideal to read).
  // Reuse the session's active flow run; create one if the session never booted
  // a flow. Fail-open: a runDir-resolution error must not block the council.
  let runDir: string | undefined;
  try {
    const nodePath = await import("node:path");
    const flowDir = await ensureFlowDir(host.bash.getCwd());
    let runId = host._activeRunId ?? (await getActiveRunId(flowDir));
    if (!runId) {
      runId = (await createRun(flowDir)).id;
      await setActiveRunId(flowDir, runId);
      host._activeRunId = runId;
    }
    runDir = nodePath.join(flowDir, "runs", runId);
  } catch (err) {
    logger.error("router", "runDir resolution failed (decisions.lock will be skipped)", { error: err });
  }

  // Captures the post-debate action so we can auto-continue on
  // "continue_session" (user chose to keep working with the debate result).
  let chosenAction: string | undefined;

  // Clear the CouncilManager relay fields BEFORE the run, not after. Only
  // tool-engine's auto-council branch cleared them (read-then-null at
  // :851-861), so a `/council` slash run left `lastIntentKind` (and
  // `lastPostDebateAction`) set for the rest of the process — and the next
  // reader could not tell "this run locked nothing" from "the previous run
  // locked evaluation". Clearing here (not in `finally`) is deliberate: the
  // auto-council caller reads these AFTER draining this generator, so a
  // finally-clear would wipe the values it is waiting for.
  host.councilManager.setLastPostDebateAction(null);
  host.councilManager.setLastIntentKind(null);

  try {
    const gen = runCouncil(
      topic,
      host.modelId,
      host.conversation.view(),
      host.session?.id,
      llm,
      host.councilManager.createQuestionResponder(),
      host.councilManager.createPreflightResponder(),
      processMessageFn,
      {
        skipClarification: options?.skipClarification,
        userModelMessage: options?.userModelMessage,
        cwd: host.bash.getCwd(),
        councilStats, // NEW — share orchestrator's stats object with runCouncil (Phase 14 CQ-01)
        signal,
        // Agent-convened run — no human to answer the launch card, the
        // preflight approval or the mid-debate escalation card.
        suppressPreDebateCards: options?.suppressPreDebateCards,
        // Agent-convened run — suppress ALL hardcoded post-debate decision
        // surface; the agent decides what happens after the synthesis.
        suppressPostDebate: options?.suppressPostDebate,
        // Gate A — thread the caller's already-classified scope so runCouncil
        // doesn't pay for a second self-classify round-trip.
        externalTopic: options?.externalTopic,
        skipPil: options?.skipPil,
        synthesisOutputContract: options?.synthesisOutputContract,
        outputLanguage: options?.outputLanguage,
        languagePolicy: options?.languagePolicy,
        planAuthorModelId: options?.planAuthorModelId,
        onCouncilRecord: options?.onCouncilRecord,
        // When the Context Rail is active it carries leader/panel/cost as
        // ambient sidebar rows, so suppress the duplicate inline summary.
        suppressInlineMeta: isContextRailEnabled(),
        runDir, // B1 — persist decisions.lock.md for the /council slash path
        // #2 — isolated research bridge. Same StreamRunner sub-agent the /ideal
        // sprint-runner uses (runTaskRequest): a budget-capped, near-empty
        // explore child runs the debate's research phase so its multi-step tool
        // clutter never accretes into the council thread/context. Threads the
        // council abort signal so Esc cancels the research child too.
        // Relay the research child's per-tool activity to the SubagentStatus
        // surface so the transcript shows live "→ …" lines instead of going
        // silent while the isolated research sub-agent works.
        runIsolatedTask: (request) =>
          host
            .runTaskRequest(
              request,
              (detail) => {
                if (signal?.aborted) return;
                host.emitSubagentStatus({ agent: request.agent, description: request.description, detail });
              },
              signal,
            )
            .finally(() => host.emitSubagentStatus(null)),
        onPostDebateAction: (action) => {
          chosenAction = action;
          // Relay to the auto-council caller (tool-engine) so nested runs honor
          // the user's choice instead of always continuing.
          host.councilManager.setLastPostDebateAction(action);
        },
        onIntentLocked: (kind) => {
          // Relay the launch-card lock across the same seam as
          // onPostDebateAction, so the auto-council caller (tool-engine) can
          // resolve the run's authoritative kind instead of falling back to
          // the post-hoc synthesis regex.
          host.councilManager.setLastIntentKind(kind);
        },
      },
    );

    let result: IteratorResult<StreamChunk, string | null>;
    // Hold back runCouncil's terminal `done`. The /council slash consumer
    // (use-app-logic.tsx) does `for await (chunk of gen) { if (chunk.type ===
    // "done") break; }` — so forwarding runCouncil's end-of-debate `done`
    // strands THIS generator before the continue_session auto-continue below
    // ever runs (the generator is suspended at the yield and never resumes).
    // Swallow it here and re-emit our own `done` after the optional
    // continuation so the consumer terminates at the right boundary.
    let innerDoneSeen = false;
    do {
      result = await gen.next();
      if (!result.done && result.value) {
        if (result.value.type === "done") {
          innerDoneSeen = true;
          continue;
        }
        yield result.value;
      }
    } while (!result.done);

    // A cancelled tool must not commit a late council result to the main session.
    if (signal?.aborted) return;

    const synthesis = result.value;
    // Keep lastSynthesis FULL (the raw JSON is needed for output-kind detection
    // in the convene follow-up), but persist only the READABLE prose as the
    // assistant turn so the conversation history isn't a raw evaluation blob.
    host.councilManager.setLastSynthesis(synthesis);

    if (options?.userModelMessage && synthesis) {
      host.appendCompletedTurn(options.userModelMessage, [
        { role: "assistant", content: extractReadableSynthesis(synthesis) },
      ]);
    }

    // Keep working in THIS session when the chosen action calls for it
    // (continue_session → carry the conclusion; implement → execute action
    // items). postDebateContinuation is the single source of
    // truth shared with the auto-council caller (tool-engine). Re-entering
    // processMessage also writes real message rows, which is what makes the
    // session resumable (the /council slash path otherwise leaves no messages
    // and is filtered from the resume picker). Guarded by ownsController so it
    // fires ONLY on the top-level slash path, never when nested inside
    // processMessage (auto-council) or drained by the runDebate tool — those
    // callers manage their own continuation.
    // The neutral continuation is the fallback for a run whose post-debate
    // surface was SUPPRESSED (`suppressPostDebate` — convene_council /
    // runDebate): with no card there is no chosenAction, so the synthesis is
    // handed to a normal agent turn and the agent decides.
    //
    // C1/C2 (2026-08-06): when the post-debate surface DID run, `chosenAction`
    // is the terminal action runCouncil resolved (`execute_plan` — the gated
    // per-phase loop already ran inside runCouncil; `save_exit`; a refine /
    // follow-up already re-synthesized in there). Re-entering here on top of
    // that is the same double-implementation defect as C1, one layer up: the
    // phase loop would finish and then a full ungated turn would run on the
    // raw synthesis — including right after a verify HALT. So a resolved
    // action means: nothing more to start here.
    const councilResolvedNext = chosenAction !== undefined;
    const continuationPrompt =
      ownsController && synthesis && !councilResolvedNext && !options?.returnOnly
        ? buildNeutralPostCouncilContinuation(synthesis) || null
        : null;
    // REMOVED 2026-08-06 (C1/C2): the `chosenAction === "implement"` branch
    // that re-built the council decision in an isolated `runTaskRequest`
    // sub-agent (env `MUONROI_COUNCIL_ISOLATE_IMPL`). `implement` is no longer
    // relayed at all — runCouncil resolves it to `execute_plan` / `save_exit`
    // before firing `onPostDebateAction` — and any resolved action nulls
    // `continuationPrompt` above, so the branch was provably unreachable.
    // Implementation of a council conclusion now runs as the gated per-phase
    // loop INSIDE runCouncil (src/council/plan-execution.ts), one turn per
    // phase, each gated on that phase's own verify command. Keeping a second
    // implementation entry point alive "just in case" is exactly how C1
    // shipped, so it is deleted rather than left armed.
    if (continuationPrompt) {
      yield { type: "content", content: "\n[Continuing with the debate conclusion…]\n" };
      host.councilManager.setContinuation(true);
      try {
        // processMessage emits its own terminal `done`, which becomes the
        // consumer's break boundary — so the UI stops AFTER the continuation
        // turn, not before it.
        //
        // Guard the continuation with an idle+total watchdog: the per-chunk
        // stall watchdog only covers streamText byte flow, NOT a turn that
        // wedges inside a tool call (a `task` sub-agent or long `bash`).
        // Session 578b2eae7099 hung exactly there — the UI froze at "Council
        // working… elapsed 0s" with no rescue. On fire we abort the turn and
        // surface a toast instead of hanging forever.
        const { withTurnWatchdog, TurnStallError } = await import("./turn-watchdog.js");
        // Inside an `/ideal` run `totalMs` comes back 0 (guard disabled) while
        // `idleMs` is unchanged — see council-continuation-budget.ts.
        const { idleMs, totalMs } = getCouncilContinuationWatchdogMs();
        try {
          yield* withTurnWatchdog(host.processMessage(continuationPrompt, options?.observer), {
            idleMs,
            totalMs,
            label: "council continuation turn",
            // Defect A fix: this nested call used to wire ONLY
            // shouldSuppressFire (and only isInteractivePaused at that),
            // leaving it blind to the exact two progress signals the
            // sibling top-level watchdog (~4111-4116) relies on —
            // isToolActivityLive (an in-flight bash/task call) and
            // hasProgressSince (a provider request issued inside the
            // window that just elapsed). A council continuation re-enters
            // preStreamPhase (e.g. "flowGate"), whose leader-tier assessor
            // pings hasTurnProgressSince for its whole lifetime — without
            // this wiring that ping was invisible here and a healthy,
            // still-working continuation could be killed at idleMs even
            // though the sibling call guarantees it would not be.
            shouldSuppressFire: () => isInteractivePaused() || isToolActivityLive(),
            hasProgressSince: (sinceMs) => hasTurnProgressSince(sinceMs),
          });
        } catch (err) {
          if (err instanceof TurnStallError) {
            host.abortController?.abort(new DOMException(err.message, "TimeoutError"));
            yield { type: "error", content: `Council continuation stalled — ${err.message}` };
            yield { type: "done" };
          } else {
            throw err;
          }
        }
      } finally {
        host.councilManager.setContinuation(false);
      }
    } else if (innerDoneSeen) {
      // Non-continuation paths (save_exit, nested auto-council, sprint drain)
      // still need the terminal `done` the consumer expects.
      yield { type: "done" };
    }
  } finally {
    // A card abandoned mid-debate (turn aborted, or this generator unwound by
    // the turn watchdog's it.return()) never resolves, so its
    // beginInteractivePause() would leak and suppress the turn watchdog for the
    // rest of the process. Runs on every exit path — normal, throw, unwind.
    host.councilManager.releasePendingWaits();
    if (ownsController && host.abortController?.signal === controllerSignal) {
      host.abortController = null;
    }
  }
}

/** The runProductLoopV1 payload the flow reads (mirrors `Agent.runProductLoopV1`'s parameter). */
export interface ProductLoopFlowPayload {
  subcommand: "start" | "status" | "resume" | "abort" | "ship" | "review";
  idea?: string;
  runId?: string;
  flags: {
    maxCost?: number;
    maxSprints?: number;
    doneThreshold: number;
    budgetTokens?: number;
    stack?: string;
    noCustomerDebate?: boolean;
    noPriorContext?: boolean;
    forceCouncil?: boolean;
    mode?: "maintain" | "new";
    ghPr?: boolean;
  };
}

/** What the product loop reads beyond the council host. */
export interface ProductLoopFlowHost extends CouncilFlowHost {
  readonly idealAutopilot: IdealAutopilotHost;
  renderIdealCoordinationStatus(): Promise<string>;
  abortIdealCoordination(): Promise<string>;
  readIdealRun(): IdealCoordinationRun | null;
  detectVerifyRecipe(): Promise<VerifyRecipe | null>;
  _buildRecentTurnsSummary(): string | null;
  beginAutonomousElevation(): void;
  endAutonomousElevation(): void;
}

export async function* runProductLoopFlow(
  host: ProductLoopFlowHost,
  payload: ProductLoopFlowPayload,
  options?: { observer?: ProcessMessageObserver; userModelMessage?: ModelMessage },
): AsyncGenerator<StreamChunk, void, unknown> {
  if (host.executionRole === "orchestrator") {
    // status/abort read or stop state the host already holds — answered here,
    // never forwarded to the model (see ideal-coordination.ts).
    if (payload.subcommand === "status") {
      yield { type: "content", content: await host.renderIdealCoordinationStatus() };
      yield { type: "done" };
      return;
    }
    if (payload.subcommand === "abort") {
      yield { type: "content", content: await host.abortIdealCoordination() };
      yield { type: "done" };
      return;
    }
    const goal = payload.idea?.trim();
    if (payload.subcommand === "start") {
      // Arming persists the record (with the autopilot state) in one write.
      const startHead = readHeadCommit(host.bash.getCwd());
      const run = await host.idealAutopilot.arm({
        goal: goal || "(the current conversation's goal)",
        startedAt: new Date().toISOString(),
        ...(startHead ? { baseCommit: startHead } : {}),
      });
      let saved = true;
      try {
        saved = host.readIdealRun()?.startedAt === run.startedAt;
      } catch (err) {
        logger.warn("orchestrator", "/ideal: run record unreadable after saving", { error: String(err) });
        saved = false;
      }
      if (!saved) {
        yield {
          type: "content",
          content:
            "Warning: the /ideal run record could not be saved; /ideal status and /ideal abort will not find this run after a restart.\n",
        };
      }
    } else if (payload.subcommand === "resume") {
      // The user re-authorises the run: a fresh budget window, the turn count carries on.
      let open: IdealCoordinationRun | null = null;
      try {
        open = host.readIdealRun();
      } catch (err) {
        logger.warn("orchestrator", "/ideal resume: run record unreadable; autopilot not re-armed", {
          error: String(err),
        });
      }
      if (open) await host.idealAutopilot.arm(open, open.autopilot);
    }
    let councilReceipt = "";
    if (payload.flags.forceCouncil) {
      const receipt = await host.startCouncil({
        topic: goal || `/ideal ${payload.subcommand}${payload.runId ? ` ${payload.runId}` : ""}`,
        reason: "User explicitly requested --force-council",
        context: JSON.stringify({ subcommand: payload.subcommand, runId: payload.runId, flags: payload.flags }),
        outputContract:
          "Return council advice with evidence, unresolved questions and limitations. Do not implement or accept work.",
      });
      councilReceipt = `\nCouncil launch receipt (consume its durable result; do not poll):\n${receipt.output ?? receipt.error ?? "Council launch failed."}\n`;
      yield {
        type: receipt.success ? "content" : "error",
        content: receipt.output ?? receipt.error ?? "Council launch failed.",
      };
    }
    // The host runs the loop (ideal-autopilot.ts): it starts the next turn while
    // the root goal is open, so this prompt states the task and the fact that the
    // host continues — it does not ask the model to keep going.
    let autopilotNote = "";
    try {
      if (host.readIdealRun()?.autopilot?.status === "running")
        autopilotNote =
          "\nHost autopilot is on: while the root goal is open the host starts your next turn itself; it stops when root_status=complete is accepted (needs a recorded flow_verify pass), at a budget limit, or when you ask the user.";
    } catch (err) {
      logger.warn("orchestrator", "/ideal: run record unreadable for the autopilot note", { error: String(err) });
    }
    yield* host.processMessage(
      `Coordinate the user's /ideal ${payload.subcommand} request using planning tools and explicit bounded workers, followed by independent review.\n` +
        `Request: ${JSON.stringify({ subcommand: payload.subcommand, runId: payload.runId, flags: payload.flags })}\n` +
        (goal
          ? `User goal (preserve its language and scope):\n${goal}`
          : "Use the current conversation's goal; ask the user only if it is missing.") +
        autopilotNote +
        councilReceipt,
      options?.observer,
      undefined,
      { idealAutopilotOwner: true },
    );
    return;
  }
  const { runProductLoop } = await import("../product-loop/index.js");
  const { createCouncilLLM } = await import("../council/llm.js");
  const { withCouncilSignal } = await import("../council/index.js");
  const nodePath = await import("node:path");

  // P0-4 remainder — make Esc reach a PENDING council on the `/ideal` path.
  // Re-arming `isProcessingRef` (use-app-logic.tsx) got the keypress as far as
  // `agent.abort()`, but abort() is `host.abortController?.abort()` (:882) and
  // the `/ideal` SLASH path never created one: unlike the auto-council path,
  // it does NOT run inside processMessage (which sets it at :4262) — the TUI
  // calls `agent.runProductLoopV1(payload)` directly. So `abort()` hit a null
  // controller and was a total no-op, and the two `runIsolatedTask` sites
  // below that already read `host.abortController?.signal` got `undefined`.
  // Identical defect and identical fix to `runCouncilV2` (:2183-2187); only
  // tear down a controller we own.
  const ownsController = !host.abortController;
  if (ownsController) {
    host.abortController = new AbortController();
  }
  const signal = host.abortController?.signal;

  const productStats = {
    calls: 0,
    startMs: Date.now(),
    phases: [] as Array<{ name: string; durationMs: number }>,
  };
  // Second half of the same defect: even WITH a controller, no product-loop
  // call site passes a signal — `llm.generate(...)` (loop-driver, sprint-
  // planner, done-gate, gather, backlog-builder, criteria-seed, cross-run-
  // memory, assumption-ledger), `runDebate(spec, config, ctx.llm)` with no
  // `config.signal` (loop-driver.ts:761 vs debate.ts:692) and the sprint-
  // planning `runCouncil` with no `options.signal` (sprint-runner.ts:821).
  // `withCouncilSignal` is the council's existing one-place injector for
  // exactly this; reuse it rather than threading a signal through ten
  // product-loop modules. `runCouncil` re-wraps with its own (undefined)
  // signal downstream, which is a no-op passthrough that keeps ours.
  const llm = withCouncilSignal(
    createCouncilLLM(host.bash, host.mode, host.session?.id, productStats, undefined, host.getPromptCacheSessionId()),
    signal,
  );
  // Autonomous-execution permission for the product loop. Both closures below
  // elevate through the SAME depth-counted pair — rationale, the live evidence
  // for it (impl turn wedging at tool_approval_request; the abandoned child
  // that outlives the sprint deadline) and why it must not be per-call
  // save/restore all live on `beginAutonomousElevation`. Keep it one
  // mechanism: fixing only one of these two sites leaves the leak alive across
  // the cross-site interleaving, which is the reachable one.
  const self = host;
  const processMessageFn = (m: string): AsyncGenerator<StreamChunk, void, unknown> =>
    (async function* () {
      self.beginAutonomousElevation();
      try {
        yield* self.processMessage(m, options?.observer);
      } finally {
        self.endAutonomousElevation();
      }
    })();
  // Isolated bounded task-runner bridge for the sprint implement stage: a fresh
  // child context (getSubAgentBudgetChars cap, independent compaction) that does
  // NOT inherit this turn's council-debate history — the root fix for the live
  // ctx-overflow wedge. Returns a compact ToolResult (absorbed, no parent bloat).
  // Same autonomous-permission elevation as the streamed path above.
  const runIsolatedTask = async (
    request: import("../types/index.js").TaskRequest,
    // N3 — per-call cancellation + activity relay. Without `abortSignal` the
    // sprint's total-elapsed deadline could only stop AWAITING the child; the
    // child itself kept streaming and billing (measured: 220s / 32 steps /
    // 29.8% of a run's spend after the run was declared dead).
    opts?: { abortSignal?: AbortSignal; onActivity?: (detail: string) => void },
  ) => {
    self.beginAutonomousElevation();
    try {
      // Live activity bridge: the isolated implement stage absorbs its own
      // stream (compact ToolResult only at the END), which left the main
      // panel silent for the whole stage. Relay per-tool activity through
      // the SubagentStatus channel the UI already renders (SubagentActivity
      // line + /ideal sprint status strip).
      return await host.runTaskRequest(
        request,
        (detail) => {
          if (host.abortController?.signal.aborted) return;
          self.emitSubagentStatus({ agent: request.agent, description: request.description, detail });
          opts?.onActivity?.(detail);
        },
        combineAbortSignals(host.abortController?.signal, opts?.abortSignal),
      );
    } finally {
      // Release the permission FIRST. `emitSubagentStatus` synchronously calls
      // externally-registered UI listeners (`subagentStatusListeners`) with no
      // guard, so one throwing listener propagates out of this `finally` — and
      // in the previous order that skipped the restore entirely, stranding the
      // session in `auto-edit` for the rest of its life. Clearing a status line
      // is cosmetic; dropping back out of an elevated permission mode is not,
      // so it must not be downstream of anything that can throw.
      self.endAutonomousElevation();
      self.emitSubagentStatus(null);
    }
  };
  // F7 — the flow dir belongs to the RUN, not to the tool cwd, which the bash
  // `cd` handler mutates permanently. See src/flow/run-root.ts.
  const flowDir = nodePath.join(runAnchoredStateRoot(host.bash.getCwd()), ".muonroi-flow");

  // P2.7 (LLM-first — no-regex routing): the work-depth tier that decides
  // /ideal's route is judged by the MODEL (the same depthTier the PIL Layer-1
  // classifier emits for chat turns), NOT by a keyword scorer. The old regex
  // `scoreComplexity` mis-tiered plainly-phrased heavy work — a "merge / vendor
  // / rename" refactor scored LOW because it lacked the FORCE_HIGH keywords —
  // which hot-pathed genuinely heavy tasks with zero interview/council. Only
  // meaningful for "start"; other subcommands ignore it.
  let complexity: "low" | "medium" | "high" | undefined;
  let needsClarification: boolean | undefined;
  let sufficiencyMissing: readonly import("../pil/layer1-intent.js").SufficiencyMissing[] | undefined;
  let routeForceCouncil = payload.flags.forceCouncil;
  if (payload.subcommand === "start" && payload.idea) {
    let depth: import("../pil/llm-classify.js").DepthTier = "standard";
    try {
      const { createLlmClassifier } = await import("../pil/llm-classify.js");
      const { probeRepoGrounding } = await import("../pil/repo-grounding-probe.js");
      const { getRepoStructureHints } = await import("../pil/repo-structure-hints.js");
      const classify = createLlmClassifier(host.modelId, {
        routeFastTier: true,
        // /ideal routing needs a reliable depth verdict; allow cross-provider
        // fallback so an agentic/no-fast-tier session model (e.g. xai) doesn't
        // strand the classify at fail-open. Bounded by CLASSIFY_TOTAL_BUDGET_MS.
        crossProviderFallback: true,
      });
      const res = await classify(payload.idea);
      if (res?.depthTier) {
        depth = res.depthTier;
      } else {
        // Same convention as PIL Layer 1: a null/garbled depth defaults to the
        // safe middle. Logged so a persistently-null classifier is diagnosable.
        console.error(
          `[ideal/route] model depth classify returned no depthTier — defaulting to "standard". idea=${JSON.stringify(payload.idea.slice(0, 80))}`,
        );
      }
      // LLM-first clarity signal — feeds the downstream interview as a hint.
      if (res?.needsClarification === true) needsClarification = true;

      // Design B — deterministic repo-grounding probe. Trigger on Layer-1
      // OUTPUT (ambiguity), NOT a prompt regex: run only when the verdict is
      // non-trivial (depth !== "quick") OR low-confidence, so a well-specified
      // trivial task still hot-paths on one cheap call. The probe itself is
      // deterministic (REPO_DEEP_MAP index + bounded on-disk reads, no LLM).
      // Once it runs its MEASURED facts drive routing — confidence is
      // trigger-only and can no longer override grounding.
      const lowConfidence = (res?.confidence ?? 1) < 0.7;
      if (depth !== "quick" || lowConfidence) {
        try {
          const hints = getRepoStructureHints(process.cwd());
          const probe = probeRepoGrounding(payload.idea, hints, { cwd: process.cwd() });
          if (probe.ran) {
            // Invariant: probe ran AND zero matched files, or a symbol
            // collision → route INTO Council (the arbiter). Never direct-
            // dispatch from weak grounding.
            if (probe.groundingUncertainty) {
              needsClarification = true;
              depth = depth === "quick" ? "standard" : depth;
            }
            // Measured size escalation: a large grounded surface routes heavy
            // regardless of the sentence-level classify verdict.
            if (probe.bucket === "large") depth = "heavy";
            console.error(
              `[ideal/route] grounding probe: files=${probe.matchedFiles} loc=${probe.totalLoc} ` +
                `dirs=${probe.matchedDirs} collision=${probe.collision} bucket=${probe.bucket} ` +
                `uncertainty=${probe.groundingUncertainty} → depth=${depth}`,
            );
          }
        } catch (err) {
          // Fail-open: a probe hiccup must never block /ideal (No-Silent-Catch).
          console.error(`[ideal/route] grounding probe failed, ignoring: ${(err as Error)?.message}`);
        }
      }
    } catch (err) {
      // Fail-open: never block /ideal on a classify hiccup (No-Silent-Catch).
      console.error(`[ideal/route] depth classify failed, defaulting to "standard": ${(err as Error)?.message}`);
    }

    // Council routing gate (model-signal, no hardcoded depth→council table).
    //
    // History: /ideal used to force Council UNCONDITIONALLY because the cheap
    // classify was too noisy to gate on — the SAME architectural prompt scored
    // `heavy` on one run and `standard` the next, so routing flip-flopped. That
    // noise was root-caused (2026-07-15, harness-measured): the session model
    // could be an agentic model (e.g. grok-composer) that ignores the terse
    // 8-word classify contract and emits task-planning prose → null → fail-open
    // "standard"; and stream errors were swallowed into the same null. Both are
    // now fixed in llm-classify.ts (cross-provider route to a keyed instruction-
    // follower + No-Silent-Catch error surfacing), so the depth/clarity signal
    // is reliable enough to gate on.
    //
    // Gate: only a genuinely TRIVIAL /ideal — the model says depth=quick AND
    // not-underspecified — skips Council and takes the product-loop hot-path
    // (single sprint, no debate; index.ts complexity==="low" branch). Anything
    // else (standard, heavy, or any underspecified request) still runs the full
    // Council/loop-driver pipeline: scan source → adaptive interview → leader-
    // tier assessment + debate AFTER scope is understood. When the model is
    // uncertain (null depth → "medium") it routes INTO Council, the arbiter —
    // never a hardcoded default. Explicit `--maintain` still opts out entirely.
    complexity = depth === "heavy" ? "high" : depth === "quick" ? "low" : "medium";
    sufficiencyMissing = undefined;
    if (payload.flags.mode !== "maintain") {
      const trivial = depth === "quick" && needsClarification !== true;
      if (!trivial) routeForceCouncil = true;
    }
  }

  // Feature A — conversation handoff. When the user discussed a topic in chat
  // and then ran `/ideal <vague reference>` (or entered ideal via NL/tool),
  // capture a recent-turns summary and ride it on a separate channel into the
  // loop so the clarifier + council debate inherit the discussion. The idea
  // stays the user's literal text (payload.idea). Only meaningful for "start".
  const conversationContext =
    payload.subcommand === "start" && isIdealConversationHandoffEnabled()
      ? (host._buildRecentTurnsSummary() ?? undefined)
      : undefined;

  // The run-scoped "no limits" switch (src/utils/ideal-run-scope.ts). Every
  // resumption of the product loop — and everything it reaches through
  // processMessageFn, runIsolatedTask and the council LLM — runs inside the
  // scope. This method's own `for await` below does not, so neither does the
  // TUI that drives it, nor any chat turn it starts concurrently or afterwards.
  const gen = scopeGeneratorToIdealRun(
    runProductLoop({
      subcommand: payload.subcommand,
      idea: payload.idea ?? "",
      runId: payload.runId,
      flowDir,
      sessionModelId: host.modelId,
      llm,
      // No maxCost / budgetTokens: `/ideal` has no spend cap and no token budget
      // (user decision). maxSprints is set only when the user typed it.
      flags: {
        maxSprints: payload.flags.maxSprints,
        doneThreshold: payload.flags.doneThreshold,
        stack: payload.flags.stack,
        forceCouncil: routeForceCouncil,
      },
      respondToQuestion: host.councilManager.createQuestionResponder(),
      respondToPreflight: host.councilManager.createPreflightResponder(),
      cwd: host.bash.getCwd(),
      processMessageFn,
      runIsolatedTask,
      // Mode C — wire verify-recipe detector so runProductLoop auto-detect can probe cwd.
      detectVerifyRecipe: () => host.detectVerifyRecipe(),
      skipPriorContext: payload.flags.noPriorContext === true,
      conversationContext,
      complexity,
      needsClarification,
      sufficiencyMissing,
      // Mode C explicit override + gh pr create opt-in (see .planning/MAINTAIN-MODE.md).
      mode: payload.flags.mode,
      ghPr: payload.flags.ghPr === true,
      // Chat session id — used as the FK key for interaction_logs telemetry.
      // The /ideal runId is NOT a sessions.id and would silently fail FK insert.
      sessionId: host.session?.id,
      // S4 — the SAME controller that already gates `runIsolatedTask` (via
      // `combineAbortSignals` above) and this method's own `for await`
      // teardown below. Threaded into DriverContext so the sprint-level
      // verify-fix loop can check `.aborted` directly instead of only
      // learning about an abort indirectly through a failed isolated call.
      abortSignal: signal,
    } as Parameters<typeof runProductLoop>[0]),
    `ideal:${payload.subcommand}`,
  );

  try {
    for await (const chunk of gen) {
      yield chunk;
      // Hard-stop guard, same shape as runCouncil's `userAborted()` phase
      // check (council/index.ts). Aborting the in-flight model call is not by
      // itself enough to end the turn: every product-loop phase wraps its work
      // in fail-open try/catch (e.g. the debate retry at loop-driver.ts:1119),
      // so a swallowed AbortError would let the loop march into the NEXT phase
      // and keep spending. Breaking here unwinds `gen` via its `return()`, so
      // the TUI's own `for await` ends and the turn is actually cancelled.
      // Latency is bounded by one in-flight sub-call.
      if (signal?.aborted) break;
    }
  } finally {
    // Release the controller we created above so the next turn starts clean.
    // Guarded on ownsController + identity so an abort during a nested run
    // cannot null out a controller that belongs to an enclosing processMessage
    // turn. Mirrors runCouncilV2 (:2405-2407).
    if (ownsController && host.abortController?.signal === signal) {
      host.abortController = null;
    }
    // Same invariant runCouncilV2 already enforces (:2404). `/ideal` uses the
    // SAME `createQuestionResponder` / `createPreflightResponder` closures, and
    // those bracket every open card with `beginInteractivePause()`. A card
    // abandoned mid-run — the user hits Esc, the UI breaks out of its
    // `for await` (which unwinds this generator via `gen.return()`), or the
    // run throws while a card is open — never resolves, so its pause would
    // leak. `pauseDepth` is process-global, so ONE leak permanently disarms
    // `shouldSuppressFire` for the top-level turn watchdog (:3568) and the
    // provider stall watchdog (tool-engine.ts:1977) for every LATER chat turn
    // in the process. Runs on every exit path — normal, throw, unwind.
    host.councilManager.releasePendingWaits();
  }
}
