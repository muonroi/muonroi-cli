import type { ToolSet } from "ai";
import { isPlanExecution } from "../pil/layer6-output.js";
import { taskTypeToMaxTokens } from "../pil/task-tier-map.js";

/**
 * Resolve the per-turn `maxOutputTokens` budget.
 *
 * Normally the budget is derived from the PIL-classified `taskType`
 * (`taskTypeToMaxTokens`). But a PLAN-EXECUTION turn — a handoff into the host
 * orchestrator via `processMessageFn` carrying an already-reviewed plan, marked
 * with `SPRINT_EXECUTION_MARKER` (/ideal) or `COUNCIL_PLAN_EXECUTION_MARKER`
 * (the council's per-phase loop) — is a KNOWN code-writing task that must not
 * be starved by a noisy classify. Observed live (2026-07-10, flow-core
 * migration): the impl prompt was classified `analyze`/default → capped at
 * 4_096 output → the model spent the whole budget narrating its plan, hit
 * `finishReason:"length"` mid-word, produced ZERO code, and the turn wedged.
 *
 * Fix: for a plan-execution turn, floor the budget at the build/generate
 * tier (12_288) regardless of the classified type. Scoped to the markers only
 * (NOT the broad `isImplementationIntent`) so ordinary refactor/debug turns
 * keep their intentionally tighter L6 budgets.
 *
 * I3: this used to call `isSprintPlanExecution` directly, so when the council
 * marker was added it landed in pipeline.ts alone — `pipeline.ts` forces
 * `deliverableKind:"code"` but leaves `taskType` alone, so a council phase turn
 * classified `analyze` got exactly the 4,096-token cap described above.
 */
export function resolveTurnMaxOutputTokens(pilCtx: { taskType: string | null; raw?: string }): number {
  const base = taskTypeToMaxTokens(pilCtx.taskType);
  if (isPlanExecution(pilCtx.raw ?? "")) {
    return Math.max(base, taskTypeToMaxTokens("build"));
  }
  return base;
}

export class SimpleMutex {
  private queue: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    const previous = this.queue;
    this.queue = lockPromise;
    await previous;
    try {
      return await fn();
    } finally {
      resolveLock();
    }
  }
}

/** Tools that produce zero side-effects — safe for Q&A-only (direct-answer) mode. */
function stripWriteTools(tools: ToolSet): ToolSet {
  const readonly = new Set([
    "read_file",
    "grep",
    "bash_output_get",
    "process_list",
    "delegation_read",
    "delegation_ack",
    "delegation_list",
    "ee_query",
    "ee_health",
    "usage_forensics",
    "lsp_query",
    "setup_guide",
    "convene_council",
    "read_pil_context",
    "selfverify_status",
    "selfverify_result",
    "selfverify_list",
    "list_vision_cache",
    "ee_feedback",
    "ee_write",
  ]);
  const result: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (readonly.has(name) || name.startsWith("respond_") || name.startsWith("mcp_")) {
      result[name] = tool;
    }
  }
  return result as ToolSet;
}

/**
 * Pure tool-set selection for a turn — extracted from `executeToolEngine`'s
 * assembly so it is unit-testable without the whole tool-engine's I/O
 * plumbing. Exported for the test.
 *
 * Precedence (first match wins):
 *   1. The provider itself does not support client tools at all → none,
 *      full stop (a hard capability ceiling — nothing below can override it).
 *   2. `firstTurnToolsEnabled` (round-12 parity fix G2, made opt-in in
 *      round 2): the FIRST turn of a session, when the project has
 *      EXPLICITLY set `firstTurnTools: true` in `.muonroi-cli/settings.json`
 *      (see `isFirstTurnToolsEnabledByProject`) → the full tool set. A
 *      project instruction may require a tool call unconditionally at
 *      session start (e.g. "run briefing.sh first") regardless of how
 *      trivial the user's own first message looks; giving zero (or
 *      read-only-only) tools on that turn left the model with an
 *      instruction it could not follow, and it emitted raw native
 *      tool-call markup as its entire answer trying anyway (measured live,
 *      session 08a9c9a84990 — see FINDINGS.md G1/G2). Bounded to the FIRST
 *      turn only, so an ordinary LATER chitchat turn still saves tokens.
 *      Round 2: this used to trigger on merely HAVING an
 *      AGENTS.md/CLAUDE.md (`loadCustomInstructions() !== null`) — a real
 *      cost/latency change (more tool schemas in the first prompt) for
 *      every project with an instructions file, most of which have no
 *      session-start-script requirement at all. Now explicit opt-in;
 *      default (unset) behaviour for every other project is unchanged.
 *   3. `isChitchat` with no prior tool-turn in history → none (the
 *      pre-existing BUG-A-guarded token-saving path).
 *   4. `isDirectAnswer` with no prior tool-turn → read-only tools only.
 *   5. Otherwise → the full base tool set.
 */
export function selectRawToolSet(opts: {
  baseTools: ToolSet;
  supportsClientTools: boolean;
  firstTurnToolsEnabled: boolean;
  isChitchat: boolean;
  isDirectAnswer: boolean;
  priorTurnHadTools: boolean;
}): ToolSet {
  if (!opts.supportsClientTools) return {};
  if (opts.firstTurnToolsEnabled) return opts.baseTools;
  if (opts.isChitchat && !opts.priorTurnHadTools) {
    const controls: ToolSet = {};
    for (const name of ["convene_council", "read_pil_context"]) {
      if (opts.baseTools[name]) controls[name] = opts.baseTools[name];
    }
    return controls;
  }
  if (opts.isDirectAnswer && !opts.priorTurnHadTools) return stripWriteTools(opts.baseTools);
  return opts.baseTools;
}
