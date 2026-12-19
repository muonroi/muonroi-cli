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
import { ensureFlowDir } from "../flow/scaffold.js";
import type { BashTool } from "../tools/bash";
import type { AgentMode, SessionInfo, StreamChunk, SubagentStatus, TaskRequest, ToolResult } from "../types/index";
import { logger } from "../utils/logger.js";
import { isContextRailEnabled } from "../workflow/flags.js";
import type { ProcessMessageObserver } from "./agent-options";
import type { ConversationState } from "./conversation-state.js";
import { getCouncilContinuationWatchdogMs } from "./council-continuation-budget.js";
import type { CouncilManager } from "./council-manager.js";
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
