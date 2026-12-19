import type { CouncilQuestionOption } from "../types/index.js";
import type { PerspectiveVerdict } from "../workflow/plan-council.js";
import type { PlanPhase } from "./plan-artifact.js";
import type { IntentKind } from "./types.js";
import { coerceIntentKind, isDefaultEligiblePostDebateAction, isImplementationKind } from "./types.js";

export type PostDebateAction = "save_exit" | "implement" | "refine" | "ask_followup" | "retry_synthesis";

/**
 * Decide the DEFAULT post-debate action surfaced as the recommended option.
 * Extracted as a pure function so the policy is unit-testable.
 *
 * Issue #3 (post-debate default mismatch): when synthesis succeeded and no plan
 * exists yet, only an `implementation_plan`-shaped debate should default to
 * "implement" (Start Implementation — `generate_plan` was a separate, dead-code
 * "Lock plan and execute Sprint 1" action removed in 2026-08-04, see
 * docs/superpowers/specs/2026-08-04-council-intent-plan-gate-design.md). For a
 * `decision`, `evaluation`, `investigation`, or `exploration` debate the
 * synthesis IS the deliverable — the user asked a question, not for code — so
 * the default is `save_exit`.
 */
/**
 * F1 — summarize how the debate did against its PINNED success criteria, so the
 * post-debate card can distinguish "the criteria were actually met" from "the
 * synthesis reads confidently" (evidence density). `metFlags` is index-aligned
 * to `pinned` (from DebateState.finalCriteriaMet); a missing/short array treats
 * the unmapped criteria as not-met. `inconclusive` is true when the spec had
 * pinned criteria and at least one is still open — the caller ANDs this with
 * `!synthesisFailed` before reframing the card.
 */
export function summarizeCriteriaOutcome(
  pinned: string[],
  metFlags: boolean[] | undefined,
  deferredFlags?: boolean[],
): {
  total: number;
  metCount: number;
  unmetLabels: string[];
  deferredLabels: string[];
  inconclusive: boolean;
} {
  const flags = metFlags ?? [];
  const deferred = deferredFlags ?? [];
  const total = pinned.length;
  const metCount = pinned.filter((_, i) => flags[i] === true).length;
  // A criterion the leader deferred (only closable once the change is landed and
  // exercised) is NOT an unmet debate goal — it is out of the debate's reach by
  // construction. Splitting them out is what stops the card from framing a good
  // outcome as "provisional" and stops the escalation from selling extra rounds
  // that cannot move the number (session 811336618ee0: 2/4 before AND after two
  // user-granted rounds, because both open criteria required a code mutation).
  const deferredLabels = pinned.filter((_, i) => flags[i] !== true && deferred[i] === true);
  const unmetLabels = pinned.filter((_, i) => flags[i] !== true && deferred[i] !== true);
  return { total, metCount, unmetLabels, deferredLabels, inconclusive: total > 0 && unmetLabels.length > 0 };
}

export function pickPostDebateRecommendation(input: {
  synthesisFailed: boolean;
  hasEmptySections: boolean;
  refinementTopics: string[];
  confidenceLevel: "high" | "medium" | "low";
  hasPlan: boolean;
  outputKind: IntentKind;
  /**
   * F1 — count of pinned success criteria still unmet at debate end. When > 0 on
   * a successful synthesis, the criteria bar the user actually set was NOT met, so
   * we must not recommend committing (implement/plan/save) as if it were done —
   * pressing the council to close the gap dominates the evidence-density and
   * output-kind heuristics below.
   */
  criteriaUnmet?: number;
  /**
   * Session 115a59c9bb9e/49f6b8c1d8d6 — THIS turn's own PIL classification says
   * the user wants to build (pilCtx.intentKind==="task" AND
   * (pilCtx.deliverableKind==="code" OR pilCtx.taskType is code-producing)),
   * independent of what `outputKind` (the council's own locked debate-shape
   * kind) concluded. `outputKind` can be stale/mis-classified relative to a
   * later follow-up in the same debate (the launch-card lock is set once, from
   * the ORIGINAL topic) — the live defect was a turn that literally said "tiến
   * hành implement" (taskType=generate, intentKind=task) still recommending
   * "Save & Exit" because the locked kind read as analysis-shape. Optional so
   * every existing caller/test keeps working unchanged when the signal isn't
   * available.
   */
  turnWantsImplementation?: boolean;
}): { value: PostDebateAction; reason: string } {
  if (input.synthesisFailed) {
    return {
      value: "retry_synthesis",
      reason: "Re-run synthesis with a compact prompt — usually clears provider-timeout failures.",
    };
  }
  if (input.criteriaUnmet && input.criteriaUnmet > 0) {
    const n = input.criteriaUnmet;
    return {
      value: "ask_followup",
      reason: `${n} success criteri${n === 1 ? "on" : "a"} still unmet — press the council to close ${n === 1 ? "it" : "them"} before treating this as settled.`,
    };
  }
  // RULE (evidence: plan-phase.ts runPlannerPhase drafts PLAN.md from the full
  // synthesis text + exchange transcript, never from outcome.sections) — an
  // empty structured section can only block "refine" being unnecessary IF this
  // debate's deliverable actually IS its structured sections; for an
  // implementation-shape debate (by locked kind OR by this turn's own PIL
  // signal) it is not, so empty sections never veto recommending implement.
  const implementationLeaning = isImplementationKind(input.outputKind) || !!input.turnWantsImplementation;
  if (input.hasEmptySections && !implementationLeaning) {
    return { value: "refine", reason: `Fill in ${input.refinementTopics.length} section(s) the debate left empty.` };
  }
  if (input.confidenceLevel === "low") {
    return {
      value: "ask_followup",
      reason: "Press the council on the weakest claims rather than accepting a thin synthesis.",
    };
  }
  if (!input.hasPlan) {
    if (implementationLeaning) {
      return {
        value: "implement",
        reason:
          !isImplementationKind(input.outputKind) && input.turnWantsImplementation
            ? "This turn asked to implement — convert the agreed outcome into concrete steps."
            : "Convert the agreed outcome into concrete steps.",
      };
    }
    return {
      value: "save_exit",
      reason: `This was a ${input.outputKind} debate — the synthesis above is the deliverable; save it.`,
    };
  }
  return { value: "save_exit", reason: "Outcome looks solid — save and move on." };
}

/**
 * Decide whether — and with what prompt — the agent session should keep working
 * after the post-debate askcard, given the action the user chose.
 *
 * Single source of truth for BOTH continuation callers (the `/council` slash path
 * in orchestrator.runCouncilV2 and the auto-council path in tool-engine), which
 * previously diverged: the slash path only continued on `continue_session`, while
 * auto-council continued UNCONDITIONALLY with a fixed "Proceed with the recommended
 * action items" prompt — meaningless for an evaluation/decision debate that has no
 * action items, so the chosen action was effectively ignored.
 *
 * Returns the re-entry prompt to feed back into processMessage, or `null` to stop
 * at the composer (the synthesis IS the deliverable).
 *   - continue_session → carry the conclusion forward on the ORIGINAL task, but
 *     ONLY for an implementation-shaped debate. For an analysis/evaluation debate
 *     the conclusion IS the deliverable, so re-enter WITHOUT an implementation
 *     mandate (session 578b2eae7099: "Continue the original task using this
 *     conclusion" on an evaluation made the model invent phantom Phase-1..7 todos
 *     and start editing files, then the rogue turn wedged the UI).
 *   - implement → NOTHING here (C1). runCouncil owns the implement path end to
 *     end: plan draft → panel review → post-plan card → gated per-phase loop.
 *     It resolves the pick to `execute_plan` / `save_exit` before relaying, and
 *     both stop below. See the deleted-arm note in the body.
 *   - execute_plan / save_exit / refine / retry_synthesis / follow-up /
 *     undefined → stop (those either already ran or re-synthesized inside
 *     runCouncil, or are terminal by intent).
 */

/** Recover the output-shape kind the synthesis was produced under (```json { "type": … }). */
function synthesisOutputKind(synthesis: string): IntentKind | undefined {
  const m = synthesis.match(/"type"\s*:\s*"([^"]+)"/);
  // Coerce at the boundary: a synthesizer LLM can emit any free-form string here.
  // Unknown values resolve to "evaluation" (analysis-shape, safe default).
  return m ? coerceIntentKind(m[1]) : undefined;
}

/**
 * The run's authoritative intent kind. The launch-card lock wins; the synthesis
 * JSON regex is only the fallback for runs that never saw the card
 * (suppressPreDebateCards, sprintPlanningMode, resumed pre-2026-08 specs).
 *
 * Before the lock existed this inference decided the whole downstream shape:
 * session 3a8378db4adf debated a yes/no question, the regex returned
 * "evaluation", and pickPostDebateRecommendation + postDebateContinuation both
 * keyed on it.
 */
export function resolveRunKind(locked: IntentKind | undefined, synthesis: string): IntentKind {
  return locked ?? synthesisOutputKind(synthesis) ?? "evaluation";
}

/**
 * Amendment A2 (session 115a59c9bb9e/49f6b8c1d8d6) — resolve the post-debate
 * DEFAULT index by finding `recommendedAction` (pickPostDebateRecommendation's
 * own verdict) inside `options`. Never filters `options` — every entry stays
 * visible; this only picks which one is pre-selected.
 *
 * This REPLACES Amendment A1's "first default-eligible option in list order"
 * rule. A1 never looked at what was actually recommended — it just picked the
 * first option `isDefaultEligiblePostDebateAction` didn't reject, and that
 * predicate accepts everything except "implement" on an analysis-shape kind.
 * So in practice A1 almost always resolved to index 0 regardless of the
 * recommendation, because index 0 (typically "Save & Exit" / "Retry
 * Synthesis") is essentially always eligible — the exact live defect: the
 * card's label read "Save & Exit" next to a reason computed for "refine"
 * ("Fill in 9 section(s)..."), because the label came from this function
 * (index 0, list order) and the reason came from `recommendation` (a totally
 * separate computation) — two independent answers about "what's the default"
 * that had no mechanism keeping them in agreement.
 *
 * The invariant this restores: the pre-selected default, its rendered label,
 * and its rendered reason must always name the SAME option — enforced by
 * having them all read from `options[resolvePostDebateDefaultIndex(...)]`
 * rather than from two different computations. See the call site
 * (`recommendReason`/`recommendLine`) for the other half.
 *
 * `recommendedAction` is expected to already be present in `options` — every
 * value `pickPostDebateRecommendation` can return ("save_exit" | "implement" |
 * "refine" | "ask_followup" | "retry_synthesis") is unconditionally added to
 * `options` by the block(s) that build it before this is called (the
 * canonicalization block, and the hasEmptySections/synthesisFailed additions
 * in both the model-first and deterministic branches). When it is somehow
 * still missing — a contract violation, not a normal path — fall back to the
 * old A1 ranking (first `isDefaultEligiblePostDebateAction`-eligible option)
 * and log it loudly rather than silently mismatching label and reason again.
 */
export function resolvePostDebateDefaultIndex(
  options: Array<{ value: string }>,
  intentKind: IntentKind,
  recommendedAction: string,
): number {
  const recommendedIndex = options.findIndex((o) => o.value === recommendedAction);
  if (recommendedIndex >= 0) return recommendedIndex;
  console.error(
    `[council] recommended post-debate action "${recommendedAction}" is missing from the offered options ` +
      `(${options.map((o) => o.value).join(", ")}) for intent kind "${intentKind}" — falling back to the first ` +
      `default-eligible option instead of leaving the default unresolved.`,
  );
  const eligibleIndex = options.findIndex((o) => isDefaultEligiblePostDebateAction(intentKind, o.value));
  return eligibleIndex >= 0 ? eligibleIndex : 0;
}

/** The literal separator between the machine-JSON and the human prose in a synthesis. */
const READABLE_SEPARATOR = "---READABLE---";

/**
 * Extract the human-readable markdown portion of a synthesis — everything after
 * the `---READABLE---` separator (see planner.parseOutcome / orchestrator, which
 * ask the synthesizer for `<json>---READABLE---<markdown>`). Returns the whole
 * string when there is no separator (older/plain-text synthesis).
 *
 * This is the consolidated, user-facing answer (summary + strengths + failure
 * modes + roadmap + recommendation as prose). Feeding it — NOT the raw JSON — to
 * the post-council follow-up and presenting it as the final reply is what stops
 * the debate from reading as a "raw" JSON dump (session 47b3a8a546ca).
 */
export function extractReadableSynthesis(synthesis: string): string {
  if (!synthesis) return synthesis;
  const i = synthesis.indexOf(READABLE_SEPARATOR);
  return i >= 0 ? synthesis.slice(i + READABLE_SEPARATOR.length).trim() : synthesis;
}

/**
 * True when a synthesis is a build/implementation deliverable — it has an
 * "original task" left to carry forward through the build workflow. Analysis,
 * evaluation, decision and investigation syntheses are SELF-CONTAINED: the
 * readable synthesis itself IS the answer, so the post-council flow presents it
 * directly instead of re-entering a fragile follow-up turn.
 */
export function synthesisIsImplementation(synthesis: string, outputKind?: IntentKind): boolean {
  return isImplementationKind(resolveRunKind(outputKind, synthesis));
}

export function postDebateContinuation(
  action: string | undefined,
  synthesis: string,
  outputKind?: IntentKind,
): string | null {
  if (!synthesis || !action) return null;
  // IMPLEMENT is DELETED, not merely unused (C1, 2026-08-06). It used to return
  // the raw synthesis as prose — "Implement this now … carry it out through your
  // normal workflow". PIL classified that prose taskType=analyze /
  // deliverable=report (session 3a8378db4adf, interaction_logs id 2498) and the
  // turn ran as a report against planVerified:false, covering one step.
  //
  // The replacement now exists and runs INSIDE runCouncil: the plan block
  // (index.ts, `answer === "implement"`) drafts a phased .planning/PLAN.md, the
  // panelists cross-review it, and the post-plan card's `execute_plan` drives
  // src/council/plan-execution.ts one phase per turn, each gated on its own
  // verify command. `implement` therefore never reaches this function any more —
  // runCouncil resolves it to `execute_plan`/`save_exit` before relaying.
  //
  // Keeping the arm "as a fallback" is precisely how the double-implement bug
  // (C1) survived: the resolved action and the stale prose branch both existed,
  // so a single missed reset re-armed a full ungated implementation turn.
  // `generate_plan` was a separate, always-identical alias to this branch — dead
  // code, removed outright rather than repurposed (2026-08-04 design, D5).
  if (action === "continue_session") {
    const kind = resolveRunKind(outputKind, synthesis);
    // Only an implementation-shaped debate has an "original task" left to build
    // (the /ideal build flow relies on this carry-forward — do NOT null it out).
    if (isImplementationKind(kind)) {
      return `Council debate completed. Conclusion:\n\n${synthesis}\n\nContinue the original task using this conclusion.`;
    }
    // Analysis/evaluation/decision/investigation (or unknown → analysis): the
    // user chose to KEEP THE SESSION GOING without implementing. Stop at the
    // composer — the synthesis was already shown on the debate card and is
    // persisted as [Council Decision]/[Council Memory] system messages, so the
    // user's NEXT message inherits the full council context automatically
    // (buildCouncilContextBundle surfaces it under "Key Decisions"). Returning
    // null avoids the wasteful re-present turn AND the old forbid lecture, while
    // still preventing the phantom-implementation drift (nothing runs). To
    // actually build, the user picks Implement above; to keep discussing, they
    // just type — that turn inherits the council context.
    return null;
  }
  return null;
}

export interface PostPlanCardInput {
  planPath: string;
  phases: PlanPhase[];
  verdict: PerspectiveVerdict;
  /**
   * Every reviewer's concerns, flattened by `mergeReviewVerdicts` — including
   * concerns from reviewers who themselves voted `approve`. An `approve`
   * verdict can therefore still carry a non-empty `concerns` array; the card
   * must not read that as unresolved dissent (see the "Notes" line below).
   */
  concerns: string[];
  /**
   * I9 — true when the FLOW mutation gate would BLOCK every write tool inside the
   * phase turns this card is about to authorise. That is the case at heavy depth
   * when `PLAN-VERIFY.md` does not say `pass` (`canExecute`,
   * src/workflow/workflow-engine.ts:227-243), i.e. exactly the `revise`/`block`
   * verdicts. Offering "Execute anyway" there is a near-silent no-op: the phases
   * run, write nothing, fail their own verify, and the loop halts at P0 — after
   * paying for a full agent turn. The caller computes it from the real
   * `canExecute` rather than re-deriving the rule here.
   */
  gateBlocksExecution?: boolean;
  /**
   * D-3 (2026-08-07) — true when this round's outcome is IDENTICAL to the
   * round before it (same {@link reviewOutcomeSignature}), and the revise
   * that produced this round carried no new user input (the bare "Revise the
   * plan" pick, nothing typed). Withdraws `revise_plan` and says why: another
   * blind revise cannot produce a different result than the one that just
   * happened. session 947db934b573 — two empty-freetext "Revise the plan"
   * picks, ~5 min and ~15 calls each, before a third attempt finally failed
   * outright with no more information than the first.
   */
  revisionConverged?: boolean;
  /**
   * F3 N1 — plan review refused admission because the debate council was
   * DEGRADED (leader control steps fell back). Not a plan defect: a revise
   * would pay for another planner draft that the same run's review refuses
   * again, so the card offers Save only.
   */
  degraded?: { phases: string[] };
}

export interface PostPlanCard {
  question: string;
  context: string;
  options: CouncilQuestionOption[];
  defaultIndex: number;
}

/**
 * D3 — the post-plan card (design 2026-08-04). Replaces the post-debate card
 * for implementation-shape runs once the planner phase (Task 5) and the
 * panelist cross-review (Task 6) have produced a reviewed `.planning/PLAN.md`.
 * Pure builder — no I/O — mirroring `buildLaunchCard`'s shape so both cards are
 * unit-testable independent of the streaming plumbing that renders them.
 *
 * `execute_plan` is offered whenever the verdict is not `block` — `block` is a
 * deliberate "do not run this" and must not be executable from this card.
 * `revise` is different: `mergeReviewVerdicts` is severity-wins, so a single
 * reviewer whose output fails `extractStructuredVerdict` records a synthetic
 * "did not emit a structured verdict" concern at `revise` severity, which is
 * enough to force the merged verdict to `revise` even when nobody raised a
 * substantive objection — and a retry-exhausted `revise` (the retry budget in
 * `getPlanReviewDebateRetries` ran out without ever reaching `approve` or
 * `block`) is the terminal state in that case. Refusing to execute here would
 * leave the user with no path forward except hand-editing the plan outside
 * this card. So `revise` still offers `execute_plan` — labeled to admit the
 * review did not clear — but is NOT the default; only `approve` defaults to
 * `execute_plan`, `block`/`revise` both default to `revise_plan`.
 *
 * I9 (2026-08-06) narrows that one case: when `gateBlocksExecution` is set the
 * option is withdrawn anyway, because the FLOW mutation gate would block every
 * write inside the phase turns and "Execute anyway" would be a paid no-op. The
 * card says so instead of silently offering a dead button.
 *
 * I4 (2026-08-06): each phase line now carries its VERIFY COMMAND. Picking
 * execute authorises `spawn(cmd, [], { cwd, shell: true })` of an LLM-authored
 * string, once per phase (plan-execution.ts:85). This card is the consent gate;
 * the commands being consented to have to be on it.
 */
export function buildPostPlanCard(input: PostPlanCardInput): PostPlanCard {
  if (input.degraded) {
    const phases = input.degraded.phases.join(", ");
    return {
      question: "Council degraded — rerun required (not a plan defect). Save and stop?",
      context:
        [`Plan: ${input.planPath}`, `Verdict: degraded — rerun required (DEGRADED: ${phases})`].join("\n") +
        (input.concerns.length ? `\n\nWhy:\n${input.concerns.map((c) => `- ${c}`).join("\n")}` : "") +
        "\n\nRevise and execute are unavailable: this run's leader control steps fell back to defaults, so no redraft of this plan can be admitted. Rerun /council once the leader provider is healthy.",
      options: [
        {
          label: "Save & Exit",
          description: "Keep the plan on disk and stop here without executing it.",
          value: "save_exit",
          kind: "choice",
        },
      ],
      defaultIndex: 0,
    };
  }
  const phaseLines = input.phases.flatMap((p) => [
    `${p.id} — ${p.title} · ${p.acceptance.length} acceptance criteria`,
    // Never elide: an empty verify is itself the decision-relevant fact (that
    // phase cannot be gated at all — verifyPhase fails it rather than passing).
    `    verify: ${p.verify.trim() ? `\`${p.verify.trim()}\`` : "(none — this phase cannot be gated)"}`,
  ]);

  const offersExecute = input.verdict !== "block" && input.gateBlocksExecution !== true;
  const revisionConverged = input.revisionConverged === true;

  const options: CouncilQuestionOption[] = [
    ...(offersExecute
      ? [
          {
            label:
              input.verdict === "revise" ? "Execute anyway — the review asked for changes" : "Implement the whole plan",
            description: `Execute every phase in order (${input.phases.length} phase${input.phases.length === 1 ? "" : "s"}), gating each on its own acceptance criteria and running the verify command shown above it. Those commands run in a shell in this project directory.`,
            value: "execute_plan",
            kind: "choice" as const,
          },
        ]
      : []),
    // D-3 — withdrawn when this round reproduced the last round's outcome AND
    // the revise that led here carried no new input: offering it again would
    // just spend another full drafting + review cycle to relearn what the
    // card already knows.
    ...(revisionConverged
      ? []
      : [
          {
            label: "Revise the plan",
            description: "Send comments back to the planner — the plan is redrafted and re-reviewed.",
            value: "revise_plan",
            kind: "freetext" as const,
          },
        ]),
    {
      label: "Save & Exit",
      description: "Keep the plan on disk and stop here without executing it.",
      value: "save_exit",
      kind: "choice",
    },
  ];

  // Concerns are shown as informational notes, never as blocking dissent, on an
  // approved plan — mergeReviewVerdicts flattens concerns from every reviewer
  // (approving ones included), so `approve` can still carry a non-empty list.
  const concernsLabel = input.verdict === "approve" ? "Notes from review" : "Concerns from review";
  const concernsBlock =
    input.concerns.length > 0 ? `\n\n${concernsLabel}:\n${input.concerns.map((c) => `- ${c}`).join("\n")}` : "";

  // I9 — say WHY execute is missing. Without this the card just silently loses
  // an option the user was told about the last time they saw it.
  const gateBlock =
    input.gateBlocksExecution === true && input.verdict !== "block"
      ? "\n\nExecute is unavailable: depth is heavy and plan review did not approve, so the FLOW mutation gate would block every edit inside the phase turns (see .planning/PLAN-VERIFY.md). Running it would burn a turn per phase and write nothing."
      : "";

  // D-3 — say WHY revise is missing, with the concrete next step (specific
  // guidance, not another blank submit).
  const convergedBlock = revisionConverged
    ? "\n\nRevise is unavailable: the last revision carried no new instructions and reproduced this exact outcome — another blind revise would not change it. Execute anyway or save; typing specific guidance on a future attempt would."
    : "";

  return {
    question: revisionConverged
      ? offersExecute
        ? "Revising without new instructions changed nothing. Execute anyway or save and stop?"
        : "Revising without new instructions changed nothing, and execute is unavailable. Save and stop?"
      : input.verdict === "block"
        ? "Plan review blocked this plan. Revise it or save and stop?"
        : input.gateBlocksExecution === true
          ? "Plan review asked for changes, and the mutation gate would block execution. Revise it, or save and stop?"
          : input.verdict === "revise"
            ? "Plan review asked for changes. Revise it, execute anyway, or save and stop?"
            : "Plan reviewed and approved. Implement it now?",
    context:
      [`Plan: ${input.planPath}`, ...phaseLines, `Verdict: ${input.verdict}`].join("\n") +
      concernsBlock +
      gateBlock +
      convergedBlock,
    options,
    defaultIndex: revisionConverged
      ? // Conservative: don't default to executing an un-approved plan just
        // because revise is off the table — the user still explicitly picks
        // execute_plan if they want it.
        options.findIndex((o) => o.value === "save_exit")
      : input.verdict === "approve"
        ? options.findIndex((o) => o.value === "execute_plan")
        : options.findIndex((o) => o.value === "revise_plan"),
  };
}

/**
 * Neutral post-council continuation. Used by the auto-council path (tool-engine)
 * and the `/council` slash path (runCouncilV2) once they run with
 * `suppressPostDebate: true` — the hardcoded post-debate option card is
 * suppressed, so there is no `chosenAction` to branch on. Instead of the CLI deciding the next
 * step, we hand the synthesis back to a normal agent turn with a NON-BINDING
 * nudge and let the agent's own intent drive the follow-up (respond / ask_user /
 * implement). Returns "" for an empty synthesis so the caller skips re-entry.
 */
export function buildNeutralPostCouncilContinuation(synthesis: string): string {
  if (!synthesis || !synthesis.trim()) return "";
  // Feed the READABLE prose, never the raw JSON — the follow-up would otherwise
  // waste tokens re-parsing an 11k-char evaluation blob and the JSON leaks into
  // the reply. (Analysis deliverables skip this path entirely — see tool-engine.)
  const readable = extractReadableSynthesis(synthesis);
  return (
    `Council debate completed. Conclusion:\n\n${readable}\n\n` +
    `You now decide the next step based on the user's original request — do not ` +
    `stop without doing one of these:\n` +
    `  • If the conclusion IS the deliverable (analysis/evaluation/decision), ` +
    `respond to the user with it.\n` +
    `  • If a choice genuinely needs the human before proceeding, call ask_user.\n` +
    `  • If the task calls for building and the conclusion is a sufficient spec, ` +
    `implement it now through your normal workflow — do NOT re-litigate the ` +
    `decision or expand scope beyond it.`
  );
}
