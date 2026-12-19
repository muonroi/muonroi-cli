/**
 * runCouncil's run environment and shared run state.
 *
 * ONE job: own what every council step reads and the values more than one step
 * writes, so each step module (council-step-*.ts, council-post-debate-*.ts,
 * council-plan-handoff.ts) receives them as two explicit objects instead of closing
 * over `runCouncil` locals. `CouncilRunEnv` is read-only after `createCouncilRunEnv`
 * (the R0 setup: stats, cost meter, abort probe, turn terminator, degraded sink);
 * `CouncilRunState` is passed by reference and written by several steps. Values
 * written once are returned by the step that writes them.
 */
import type { PipelineContext } from "../pil/types.js";
import type { StreamChunk } from "../types/index.js";
import { getCouncilLanguage, isCouncilCostAware } from "../utils/settings.js";
import type { FlowPhase } from "../workflow/types.js";
import { resolveContractCouncilLanguage } from "./contract-language.js";
import { councilCostDelta, createCouncilBudgetGuard, formatCouncilCostLine, snapshotCouncilCost } from "./cost.js";
import type { RunCouncilOptions } from "./council-run-setup.js";
import { withCouncilSignal } from "./council-run-setup.js";
import type { CouncilPanel } from "./council-step-roster.js";
import type {
  ActionPlan,
  ClarifiedSpec,
  CouncilBudgetGuard,
  CouncilCost,
  CouncilDegradedStep,
  CouncilLLM,
  CouncilPanelTierDecision,
  CouncilStats,
  DebatePlan,
  DebateState,
  EnhancedCouncilOutcome,
  PhaseOutcomeEnvelope,
  PreflightResponder,
  QuestionResponder,
} from "./types.js";

/**
 * A step's outcome: `{ halted: true }` is an early bail — the step already yielded its
 * message, `terminalDone()` and (where it always did) `stats.bailReason`; the driver
 * returns null. Otherwise the step's results for the steps after it.
 */
export type CouncilStepResult<T> = { halted: true } | ({ halted: false } & T);

/** `runCouncil`'s parameters except `topic` (the launch card may rewrite it; the driver owns it). */
export interface CouncilRunInputs {
  sessionModelId: string;
  messages: ReadonlyArray<{ role: string; content: string | unknown }>;
  sessionId: string | undefined;
  rawLlm: CouncilLLM;
  respondToQuestion: QuestionResponder;
  respondToPreflight: PreflightResponder;
  processMessageFn: (message: string) => AsyncGenerator<StreamChunk, void, unknown>;
  options: RunCouncilOptions | undefined;
}

/** Read-only after construction; `degraded` is a collection the steps append to. */
export interface CouncilRunEnv extends CouncilRunInputs {
  stats: CouncilStats;
  interactionSessionId: string | undefined;
  budgetGuard: CouncilBudgetGuard;
  councilCostNow: () => CouncilCost;
  councilCostLine: () => string;
  costAware: boolean;
  llm: CouncilLLM;
  userAborted: () => boolean;
  terminalDone: () => Generator<StreamChunk, void, unknown>;
  degraded: CouncilDegradedStep[];
  onDegraded: (step: CouncilDegradedStep) => void;
  contractLanguage: string | undefined;
}

/** R0 — the council's setup, before any provider is resolved. */
export function createCouncilRunEnv(inputs: CouncilRunInputs): CouncilRunEnv {
  const { sessionId, rawLlm, options } = inputs;
  const stats: CouncilStats = options?.councilStats ?? { calls: 0, startMs: Date.now(), phases: [] };
  // F7 — sprint-planning passes the product-RUN id as sessionId (no session row:
  // interaction_logs FK-reference sessions(id)); route those rows like a sessionless
  // council instead of inserting under an id that has no row.
  const interactionSessionId = options?.sprintPlanningMode ? undefined : sessionId;
  // FC3 — this council's spend: the stats object its LLM bills into (the same object
  // as `stats` on the orchestrator path), measured from here so a stats object shared
  // with other councils still yields a per-council figure. The budget guard counts
  // from the same baseline, so pre-debate calls (plan, leader steps) count too.
  const costStats: CouncilStats = rawLlm.councilStats ?? stats;
  const costBaseline = snapshotCouncilCost(costStats);
  const budgetGuard = createCouncilBudgetGuard(costStats);
  const councilCostNow = (): CouncilCost => councilCostDelta(costBaseline, snapshotCouncilCost(costStats));
  const councilCostLine = (): string => formatCouncilCostLine(councilCostNow(), budgetGuard.stop());
  const costAware = isCouncilCostAware();
  // Inject the user-abort signal into every generate-based sub-call (clarify,
  // research-need, leader-eval, opening, summary, synthesis, debate-plan retry).
  // No-op passthrough when options.signal is undefined.
  const llm = withCouncilSignal(rawLlm, options?.signal);

  // Hard-stop guard. Threading the signal into LLM calls makes them abortable,
  // but every council sub-phase wraps its work in fail-open try/catch that
  // swallows the resulting AbortError and returns normally — so without an
  // explicit check at each phase boundary the loop would march on to the next
  // phase after a cancel. `userAborted()` is checked between phases; when true
  // the run stops cleanly rather than burning the remaining (debate, synthesis)
  // LLM budget. Cancellation latency is bounded by one in-flight sub-call.
  const userAborted = (): boolean => options?.signal?.aborted === true;

  /**
   * The TURN terminator, emitted only when this council IS a turn.
   *
   * `{type:"done"}` is what the TUI's `for await` over a run treats as "the turn
   * ended" (`use-app-logic.tsx`: `if (chunk.type === "done") break;`). Under
   * `sprintPlanningMode` this council is a SUB-STEP of `/ideal`'s sprint runner,
   * not a turn — so a `done` leaking out of here breaks the enclosing `/ideal`
   * for-await and tears the whole product-loop run down with no halt card, no
   * error and no terminal event (the P0-1 "wedge": measured 2026-09-04, sprint 1
   * Planning bailed at the `participants.length < 2` guard below and the run
   * simply stopped, `sprint.planCouncil.after` never reached).
   *
   * The terminal `done` at the end of the run was already gated on this flag;
   * the eight EARLY-BAIL sites were not. Route every one of them through here so
   * a future bail cannot reintroduce the leak.
   */
  const terminalDone = function* (): Generator<StreamChunk, void, unknown> {
    if (!options?.sprintPlanningMode) yield { type: "done" };
  };

  // F3 — every leader control step that falls back to a default lands here.
  // Non-empty caps the record's confidence at "low", adds a visible DEGRADED
  // line, and keeps a plan review from treating the verdict as admission.
  const degraded: import("./types.js").CouncilDegradedStep[] = [];
  // F3b — live view for callers of a run that bails before the record is built (they read
  // `councilStats` only); replaced by a stable copy when the record is built below.
  stats.degraded = degraded;
  const onDegraded = (step: import("./types.js").CouncilDegradedStep): void => {
    degraded.push(step);
  };
  // R35 — a WORKFLOW contract council (caller-owned output format AND a fixed
  // language policy or an explicit caller language) gets a FIXED output
  // language: the councilLanguage setting if set, else the caller's language,
  // else English — never inferred from its machine-built topic. User-requested
  // contract councils (/council, convene_council via startCouncil) keep the
  // setting ("auto") exactly as before (fix round 2, N1).
  const contractLanguage =
    options?.synthesisOutputContract?.trim() && (options.languagePolicy === "fixed" || options.outputLanguage?.trim())
      ? resolveContractCouncilLanguage(getCouncilLanguage(), options.outputLanguage)
      : undefined;
  return {
    ...inputs,
    stats,
    interactionSessionId,
    budgetGuard,
    councilCostNow,
    councilCostLine,
    costAware,
    llm,
    userAborted,
    terminalDone,
    degraded,
    onDegraded,
    contractLanguage,
  };
}

/** I5 — the FLOW workflow state as it stood BEFORE this council touched it (see `flowStateBefore`). */
export interface CouncilFlowStateSnapshot {
  phase: FlowPhase | null;
  planVerified: boolean;
  planVerifyPath: string;
  /** Raw prior content, or null when the file did not exist. */
  planVerifyDoc: string | null;
}

export interface CouncilRunState {
  /** S1d — the member tier decision (roster step), revised by the critic/author separation. */
  panelTierDecision: CouncilPanelTierDecision | undefined;
  /** F6 — a critic seat still runs on the plan author's model (debate plan or plan review). */
  criticIsAuthor: true | undefined;
  /** The synthesized outcome; every re-synthesis route (retry, follow-up, refine, sprint lock) replaces it. */
  outcome: EnhancedCouncilOutcome | null;
  plan: ActionPlan | null;
  synthesisText: string;
  // `let`, not `const`: sprintPlanningMode re-invokes `runPlanning` a SECOND
  // time (the plan-lock re-synthesis below) and reassigns `synthesisText` from
  // that call's result — this must track the reason for THAT run's failure,
  // not go stale on whichever ran first. See the "empty-synthesis" bailReason
  // set at this function's final `return`.
  synthesisFailReason: string | undefined;
  // Post-debate action the user picked (hoisted so the completed-status guard +
  // the caller's auto-continue can both read it). Undefined until the card is
  // answered.
  postDebateAction: string | undefined;
  // Set only when the user picks "execute_plan" on the post-plan card below —
  // Phase E (bottom of this function) gates the new per-phase runPlanExecution
  // loop on this, never on the old flat ActionPlan `plan` variable. null under
  // `suppressPostDebate` too: that path skips this whole interactive block by
  // design (the calling agent decides what happens next, not the CLI — see the
  // option's doc comment above), so it correctly never auto-executes.
  executePlanPath: string | null;
  /**
   * I5 — the FLOW workflow state as it stood BEFORE this council touched it.
   *
   * `runPlanReview` writes `Plan Verified: yes` + `advancePhase(cwd,"execute")`
   * + `PLAN-VERIFY.md verdict: pass` (plan-phase.ts:454-460). Those are
   * CWD-SCOPED files that `canExecute(cwd, depth)` reads for EVERY subsequent
   * turn in that repo (workflow-engine.ts:227-243), and they persist after the
   * run — so a debate launched merely to discuss would leave the heavy-depth
   * mutation gate open indefinitely, and `advancePhase("execute")` silently
   * overwrites the `Phase` of an in-flight `/ideal` run in the same cwd.
   *
   * Captured before the plan block writes, restored after Phase E finishes, so
   * the unlock is scoped to the run that earned it. null when the snapshot
   * itself failed — then nothing is restored (better than restoring a guess).
   *
   * `PLAN-VERIFY.md` is snapshotted as raw content because it — not STATE.md's
   * `Plan Verified` — is what `canExecute` checks FIRST
   * (workflow-engine.ts:229-237, via `readPlanVerifyVerdict`). Restoring only
   * the STATE.md field would leave the gate wide open. The REVIEW itself is not
   * lost by this: the full reviewer output stays in `PLAN-REVIEW.md`;
   * `PLAN-VERIFY.md` is purely the gate token.
   */
  flowStateBefore: CouncilFlowStateSnapshot | null;
}

/** What the post-debate modules (card, ask, routes, plan handoff) read; built once per run. */
export interface CouncilPostDebateContext {
  env: CouncilRunEnv;
  state: CouncilRunState;
  topic: string;
  leaderModelId: string;
  panelPool: CouncilPanel["panelPool"];
  pinnedMembers: Set<string>;
  spec: ClarifiedSpec;
  pilCtx: PipelineContext | undefined;
  debatePlan: DebatePlan;
  debateState: DebateState;
  outcomeEnvelope: PhaseOutcomeEnvelope;
  randomUUID: () => string;
}

/** Initial values are the old `let` initialisers; synthesis assigns the four synthesis fields first. */
export function createCouncilRunState(): CouncilRunState {
  return {
    panelTierDecision: undefined,
    criticIsAuthor: undefined,
    outcome: null,
    plan: null,
    synthesisText: "",
    synthesisFailReason: undefined,
    postDebateAction: undefined,
    executePlanPath: null,
    flowStateBefore: null,
  };
}
