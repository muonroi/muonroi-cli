/**
 * Council steps R2-R3 — the brief.
 *
 * ONE job: build what the council argues from (conversation + project context, the
 * PIL classification, the EE warnings prefetch) and run clarify → preflight until the
 * brief is approved; stop when the user cancels.
 */
import type { CouncilExperienceResult } from "../ee/council-bridge.js";
import { queryExperience } from "../ee/council-bridge.js";
import { runPipeline } from "../pil/pipeline.js";
import type { PipelineContext } from "../pil/types.js";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { getCouncilExperienceMode } from "../utils/settings.js";
import { buildSpecFromTopic, inferSpecFromTopicOnly, runClarification } from "./clarifier.js";
import { buildCouncilContext, buildProjectSnapshot } from "./context.js";
import { EXPLICIT_COUNCIL_CLARIFY_ROUNDS, willShowLaunchCard } from "./council-run-setup.js";
import type { CouncilRunEnv, CouncilStepResult } from "./council-run-state.js";
import type { CouncilPanel } from "./council-step-roster.js";
import { reportDegraded } from "./degraded.js";
import { runPreflight } from "./preflight.js";
import type { ClarifiedSpec, CouncilParticipant } from "./types.js";

/** The approved brief and the context every later step reads. */
export interface CouncilBrief {
  conversationContext: string;
  projectCwd: string;
  repoIsEmpty: boolean;
  /** The panel, copied with empty positions; stances are assigned in place by the debate plan. */
  active: CouncilParticipant[];
  spec: ClarifiedSpec;
  pilCtx: PipelineContext | undefined;
  externalTopic: boolean;
  experienceMode: ReturnType<typeof getCouncilExperienceMode>;
  /** EE warnings, started here and awaited by the debate plan. */
  eePromise: Promise<CouncilExperienceResult>;
}

export async function* runBriefStep(
  env: CouncilRunEnv,
  panel: CouncilPanel,
  topic: string,
): AsyncGenerator<StreamChunk, CouncilStepResult<CouncilBrief>, unknown> {
  const {
    sessionModelId,
    messages,
    sessionId,
    respondToQuestion,
    respondToPreflight,
    options,
    stats,
    costAware,
    llm,
    userAborted,
    terminalDone,
    onDegraded,
  } = env;
  const { leaderModelId, participants } = panel;
  const baseContext = buildCouncilContext(messages);
  // Fall back to process.cwd() when the caller omits cwd. The old default of
  // { isEmpty: true } forced internet-first research (and skipped codebase-first
  // analysis) even when the council was invoked inside a real repo.
  const projectCwd = options?.cwd ?? process.cwd();
  const projectInfo = await buildProjectSnapshot(projectCwd);
  const conversationContext = projectInfo.snapshot
    ? `## Current Project\n${projectInfo.snapshot}\n\n---\n\n${baseContext}`
    : baseContext;
  // A HINT, not the research-mode decision. "Is the repo empty?" is unrelated
  // to "where does the answer live?", and using it as the determinant meant the
  // larger the repo the harder research steered away from external sources —
  // exactly where third-party contracts bite. Both research paths now resolve
  // the mode with decideInternetFirst (research-mode.ts) at the call site,
  // against the web tier they actually have.
  const repoIsEmpty = projectInfo.isEmpty;
  const active: CouncilParticipant[] = participants.map((p) => ({ ...p, position: "" }));

  if (userAborted()) {
    yield { type: "content", content: "\n> Council cancelled by user.\n" };
    yield* terminalDone();
    return { halted: true };
  }

  // ── Phase A + B loop: Clarify → Confirm ─────────────────────────────────────
  let spec: ClarifiedSpec = buildSpecFromTopic(topic, conversationContext);
  let approved = false;
  const phaseAStart = Date.now();

  // CQ-11: Run PIL pipeline for full context (taskType, domain, outputStyle, grayAreas)
  // Wire a classifier (same pattern as orchestrator/preprocessor.ts) so PIL's
  // scopeKind/taskType actually resolve instead of hard-degrading to UNKNOWN —
  // without an llmFallback, layer1-intent.ts never sets scopeKind, which left
  // Gate A permanently dead in production (only hand-built CouncilConfig in
  // tests exercised it).
  let llmFallback: import("../pil/llm-classify.js").LlmClassifyFn | undefined;
  let pilCtx: PipelineContext | undefined;
  if (!options?.skipPil) {
    try {
      const { createLlmClassifier } = await import("../pil/llm-classify.js");
      llmFallback = createLlmClassifier(sessionModelId, { routeFastTier: true });
    } catch (err) {
      console.error(`[council] classifier wiring failed for scope detection: ${(err as Error)?.message}`);
    }
    try {
      pilCtx = await runPipeline(topic, { sessionId, llmFallback });
    } catch (err) {
      console.error(`[council] PIL pipeline failed (fail-open, no scope grounding): ${(err as Error)?.message}`);
    }
  }

  // Gate A — out-of-repo ("external") questions must not trigger any repo read
  // inside runDebate (research phase or grounding-verify sub-agent). Fail-open:
  // pilCtx undefined on classify failure (or scopeKind absent) grounds exactly
  // as today. `options.externalTopic` (caller-threaded scope, e.g. the auto-
  // council path forwarding the main turn's already-classified scopeKind)
  // takes priority over this call's own self-classification.
  const externalTopic = options?.externalTopic ?? pilCtx?.scopeKind === "external";

  const pilSeed = pilCtx?.grayAreas?.length ? pilCtx.grayAreas : undefined;

  // CQ-11: Pre-fetch EE warnings in parallel — starts here, awaited before planDebate
  const experienceMode = getCouncilExperienceMode();
  const eePromise: Promise<CouncilExperienceResult> =
    experienceMode !== "off"
      ? queryExperience(topic, pilCtx?.domain ?? undefined, options?.signal).catch((err) => {
          // Experience warnings are optional seasoning for the planner: run without them, but say why.
          logger.debug("orchestrator", "[council] experience pre-fetch failed, continuing without warnings", {
            error: describeError(err).message,
          });
          return { warnings: [] };
        })
      : Promise.resolve({ warnings: [] });

  while (!approved) {
    if (!options?.skipClarification) {
      if (pilSeed && pilSeed.length > 0) {
        yield {
          type: "content",
          content: `\n> Clarification seeded by PIL (${pilSeed.length} gray-area question${pilSeed.length === 1 ? "" : "s"}).\n`,
        };
      }
      const clarifyGen = runClarification(
        topic,
        leaderModelId,
        conversationContext,
        respondToQuestion,
        llm,
        options?.signal,
        pilSeed,
        options?.clarifyMaxRounds ?? EXPLICIT_COUNCIL_CLARIFY_ROUNDS,
        undefined,
        costAware,
        participants.map((p) => p.model),
        // Same hint the debate research phase gets — so scope research and
        // debate research resolve the mode identically (research-mode.ts).
        repoIsEmpty,
        onDegraded,
      );
      let clarifyResult: IteratorResult<StreamChunk, ClarifiedSpec>;
      do {
        clarifyResult = await clarifyGen.next();
        if (!clarifyResult.done && clarifyResult.value) {
          yield clarifyResult.value;
        }
      } while (!clarifyResult.done);
      spec = clarifyResult.value;
    } else {
      spec = buildSpecFromTopic(topic, conversationContext);
      // Amendment A2 — auto-council skips the clarifier interview entirely, so
      // without this call `spec` stays at buildSpecFromTopic's degenerate
      // default (problemStatement = raw topic, successCriteria = ["Address the
      // topic: <first 100 chars>"]). The S1 card is about to render that as
      // "what the council understood" — boilerplate there is worse than
      // nothing. inferSpecFromTopicOnly does the same one-shot extraction the
      // clarifier itself falls back to when the user answers zero questions,
      // and it already fails open to buildSpecFromTopic on any parse/LLM
      // failure (clarifier.ts). Gated on willShowLaunchCard so a run whose
      // card never renders (suppressPreDebateCards / sprintPlanningMode) never
      // pays for this call.
      if (willShowLaunchCard(sessionId, options?.suppressPreDebateCards, options?.sprintPlanningMode, userAborted())) {
        try {
          const inferGen = inferSpecFromTopicOnly(
            topic,
            conversationContext,
            leaderModelId,
            llm,
            costAware,
            participants.map((p) => p.model),
            onDegraded,
          );
          let inferResult: IteratorResult<StreamChunk, ClarifiedSpec>;
          do {
            inferResult = await inferGen.next();
            if (!inferResult.done && inferResult.value) yield inferResult.value;
          } while (!inferResult.done);
          spec = inferResult.value;
        } catch (err) {
          // No-Silent-Catch: log with context, keep the buildSpecFromTopic
          // default assigned above — a failed inference must never block or
          // abort the run. logger.error (not console.error, and not swept
          // across the rest of this file's pre-existing console.error calls —
          // just this new catch): a bare console.error is silently dropped
          // whenever the TUI owns the terminal (isTuiActive(),
          // src/utils/logger.ts), the same defect commit 62129f5f fixed for
          // orchestrator/*.ts. "orchestrator" is the namespace every other
          // council-module logger.error call uses (there is no "council"
          // LogNamespace) — matched here for the same reason.
          logger.error(
            "orchestrator",
            "[council] inferSpecFromTopicOnly call failed (fail-open, keeping topic-only spec)",
            {
              topic: topic.slice(0, 80),
              error: describeError(err).message,
              errorCode: describeError(err).code,
              stack: (err as Error)?.stack?.split("\n").slice(0, 3),
            },
          );
          reportDegraded(onDegraded, "spec_synthesis", err);
        }
      }
      yield { type: "content", content: `\n> Auto-council: skipping clarification (PIL pre-classified).\n` };
    }

    // Guarantee context continuity on BOTH paths: the explicit `/council`
    // clarifier (synthesizeSpec / inferSpecFromTopicOnly) does not always set
    // parentContext, and the skip path sets it via buildSpecFromTopic. Attach it
    // centrally here so every downstream debate stage sees the ongoing task
    // context regardless of how the council was triggered.
    if (!spec.parentContext) {
      spec.parentContext = conversationContext?.trim() || undefined;
    }

    // B2: pin the outcome criteria into the Context Rail so the user SEES what
    // the debate is graded against (not a leader-improvised per-round criterion).
    // Emitted once here; per-round met/pending arrives via later council_meta
    // patches from debate.ts. Only emit when there is something meaningful (skip
    // the single "Address the topic" auto-fallback).
    if (spec.successCriteria.length > 0) {
      // Emit a count-matched all-false criteriaMet ALONGSIDE successCriteria so
      // the rail's Outcome block starts at 0/N. councilMeta is upsert-merged
      // ({...prev, ...patch}); without this reset a previous council's
      // criteriaMet array bleeds through (e.g. after an Esc-interrupt that
      // skipped clearLiveTurnUi) and paints stale ✓ / a wrong "N/N met" counter
      // before this debate has graded anything. debate.ts overwrites it post-eval.
      yield {
        type: "council_meta",
        councilMeta: {
          successCriteria: spec.successCriteria,
          criteriaMet: spec.successCriteria.map(() => false),
        },
      };
    }

    // Cancelled during clarification — don't pop the preflight approval card.
    if (userAborted()) break;

    const researchNeeded = true;
    // ROI: when the clarifier judged the spec ready (high confidence, no gaps),
    // the approve card is a rubber-stamp — auto-approve after showing the brief.
    const preflightGen = runPreflight(spec, participants, researchNeeded, respondToPreflight, {
      repoEmpty: repoIsEmpty,
      researchOverridable: true,
      // An agent-convened run auto-approves the pre-debate plan card too: the
      // agent already decided to convene and no human is there to answer, so a
      // blocking re-gate of the discussion plan would hang the tool call (same
      // rationale as sprintPlanningMode). The brief is still shown; it just
      // isn't blocking.
      autoApprove:
        spec.ready === true || options?.autoApprovePreflight === true || options?.suppressPreDebateCards === true,
    });
    let preflightResult: IteratorResult<StreamChunk, boolean>;
    do {
      preflightResult = await preflightGen.next();
      if (!preflightResult.done && preflightResult.value) {
        yield preflightResult.value;
      }
    } while (!preflightResult.done);
    approved = preflightResult.value;
  }

  stats.phases.push({ name: "clarify+preflight", durationMs: Date.now() - phaseAStart });

  if (userAborted()) {
    yield { type: "content", content: "\n> Council cancelled by user.\n" };
    yield* terminalDone();
    return { halted: true };
  }
  return {
    halted: false,
    conversationContext,
    projectCwd,
    repoIsEmpty,
    active,
    spec,
    pilCtx,
    externalTopic,
    experienceMode,
    eePromise,
  };
}
