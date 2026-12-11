/**
 * src/pil/pipeline.ts
 *
 * runPipeline() entry point: orchestrates 6 sequential layers with an
 * automated-work deadline. Errors/timeouts return the original fallback;
 * parent cancellation propagates. Actual human answers pause the deadline.
 *
 * CRITICAL: fallback is captured BEFORE runLayers() starts to ensure the timeout
 * path returns a pristine context (Pitfall 4 from RESEARCH.md).
 */

import { getCachedServerBaseUrl } from "../ee/auth.js";
import { getWhoAmIProfile, outputStyleFromProfile } from "../ee/bridge.js";
import { getCachedEEClientMode } from "../ee/client-mode.js";
import { classifyEeError, logEeFailure } from "../utils/ee-logger.js";
import { DEFAULT_TOKEN_BUDGET } from "./budget.js";
import { appendPilLog } from "./budget-log.js";
import { isDiscoveryEnabled } from "./config.js";
import { scoreComplexitySize } from "./layer1_5-complexity-size.js";
import { layer1Intent } from "./layer1-intent.js";
import { layer2_5Ponytail } from "./layer2_5-ponytail.js";
import { layer2Personality } from "./layer2-personality.js";
import { layer3EeInjection, surfaceCompactionArtifacts } from "./layer3-ee-injection.js";
import { layer4Flow } from "./layer4-flow.js";
import { layer5Context } from "./layer5-context.js";
import { isMetaAnalysisPrompt, isPlanExecution, layer6Output } from "./layer6-output.js";
import { applyReplyLanguageNudge } from "./reply-language.js";
import { getRepoStructureHints } from "./repo-structure-hints.js";
import { PipelineContextSchema } from "./schema.js";
import { injectSessionExperience, isSelfExperiencePrompt } from "./session-experience-injection.js";
import { bumpSessionTurn } from "./session-state.js";
import { setPilLastResult } from "./store.js";
import { PilTimeoutError, withPilExecutionBudget } from "./timeout.js";
import type { PipelineContext } from "./types.js";

const PIPELINE_TIMEOUT_FAST_MS = 1500;
// Sized from measured /api/pil-context distribution after server-side
// classify+embed parallelization (commit 5b77bab in experience-engine).
// 120-call sample: p50=1155ms, p95=2171ms, p99=2734ms, max=3105ms. 3500ms
// gives ~800ms margin over p99. Raised FAST from 200→1500 for agent comfort
// on turns where no EE serverBaseUrl is configured (brain path already uses 3500
// via getCachedServerBaseUrl() or getCachedEEClientMode()).
const PIPELINE_TIMEOUT_BRAIN_MS = 3500;

function pipelineTimeoutMs(interactive: boolean): number {
  // Allow test environments to override the timeout to avoid flaky races when
  // the test process is under load (e.g., running 1600+ tests concurrently).
  const envOverride = process.env.MUONROI_TEST_PIPELINE_TIMEOUT_MS;
  if (envOverride) {
    const parsed = parseInt(envOverride, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  if (interactive) {
    // Classification (10s), two discovery proposals (15s each), and EE layers
    // get a shared automatic budget below the default 120s turn-idle window.
    const configured = Number(process.env.MUONROI_PIL_PREP_TIMEOUT_MS);
    return Number.isFinite(configured) && configured >= 1000 ? Math.min(configured, 90_000) : 60_000;
  }
  const mode = getCachedEEClientMode();
  if (mode && (mode.mode === "thin" || mode.mode === "thin-degraded" || mode.mode === "fat")) {
    return PIPELINE_TIMEOUT_BRAIN_MS;
  }
  // Boot race fallback: detectEEClientMode() is fire-and-forget at startup
  // (src/index.ts) and its /health probe can take up to 1500ms. Any prompt
  // submitted before the probe resolves saw mode=null and fell through to the
  // 200ms FAST budget, killing the brain call. loadEEAuthToken() IS awaited
  // at boot, so a configured serverBaseUrl is a reliable signal that the user
  // intends thin mode — use BRAIN budget optimistically. If the probe later
  // fails, mode becomes "thin-degraded" which the branch above also covers.
  if (getCachedServerBaseUrl()) {
    return PIPELINE_TIMEOUT_BRAIN_MS;
  }
  return PIPELINE_TIMEOUT_FAST_MS;
}

const SKIPPED_LAYERS: Array<{ timingName: string; deltaName: string }> = [
  { timingName: "layer2-personality", deltaName: "personality-adaptation" },
  { timingName: "layer2_5-ponytail", deltaName: "ponytail-mode" },
  { timingName: "layer3-ee-injection", deltaName: "ee-experience-injection" },
  { timingName: "layer4-flow-structuring", deltaName: "flow-workflow-structuring" },
  { timingName: "layer5-context-enrichment", deltaName: "context-enrichment" },
];

async function runLayers(ctx: PipelineContext, options?: PipelineOptions): Promise<PipelineContext> {
  const pipelineStart = Date.now();
  const timings: Array<{ name: string; ms: number }> = [];
  // Track each layer's contribution to the enriched-prompt size so the
  // PIL budget log can attribute system-prompt bloat to a specific layer.
  const layerSnapshots: Array<{
    name: string;
    charsBefore: number;
    charsAfter: number;
    charsDelta: number;
    durationMs: number;
  }> = [];

  async function timed(name: string, fn: (c: PipelineContext) => Promise<PipelineContext>): Promise<void> {
    options?.signal?.throwIfAborted();
    options?.onPhase?.(name, "start");
    const start = Date.now();
    const charsBefore = ctx.enriched.length;
    const next = await fn(ctx);
    options?.signal?.throwIfAborted();
    ctx = next;
    options?.onPhase?.(name, "end");
    const ms = Date.now() - start;
    const charsAfter = ctx.enriched.length;
    timings.push({ name, ms });
    layerSnapshots.push({ name, charsBefore, charsAfter, charsDelta: charsAfter - charsBefore, durationMs: ms });
  }

  // WhoAmI v4.0: derive the output-style baseline once from the device-local profile
  // (cached, fail-open → null when EE/profile absent or privacy off). Passed into
  // layer1 so the hot layer stays off the EE/profile import path (arch boundary).
  const profileStyleBaseline = outputStyleFromProfile(getWhoAmIProfile());
  await timed("layer1-intent", (c) =>
    layer1Intent(c, {
      llmFallback: options?.llmFallback,
      profileStyleBaseline,
      recentTurns: options?.recentTurnsSummary,
      priorDepthTier: options?.priorDepthTier,
    }),
  );

  if (ctx.scopeKind === "external") {
    const { appendDecisionLog } = await import("../usage/decision-log.js");
    appendDecisionLog({
      ts: Date.now(),
      sessionId: ctx.sessionId ?? null,
      kind: "scope-gate",
      taken: false, // grounding suppressed → the expensive repo-read path is NOT taken
      reason: "external-scope: repo grounding suppressed (discovery/layer5/council research)",
      meta: {
        scopeKind: ctx.scopeKind,
        taskType: ctx.taskType ?? null,
        confidence: ctx.confidence,
      },
    }).catch((err) => console.error(`[pipeline] scope-gate decision-log write failed: ${(err as Error)?.message}`));
  }

  // Layer 1.5: deterministic complexity-size classification. Pure heuristic,
  // no LLM call, no network. Consumed by 4B (step ceiling matrix) and 4A
  // (scope-reminder cadence K). Mirrored into _intentTrace for forensics.
  {
    const sizeResult = scoreComplexitySize({
      rawText: ctx.raw,
      taskType: ctx.taskType ?? "general",
      repoHints: getRepoStructureHints(process.cwd()),
    });
    ctx = {
      ...ctx,
      complexitySize: sizeResult,
      _intentTrace: ctx._intentTrace
        ? {
            ...ctx._intentTrace,
            complexitySize: sizeResult.size,
            complexitySizeScore: sizeResult.score,
          }
        : ctx._intentTrace,
    };
  }

  // Direct-answer mode detection: when the turn is purely informational
  // (no code changes needed), we can save ~20K MCP schemas + ~1.5K write-tool
  // schemas per turn by stripping write tools and MCP servers downstream.
  // Conditions: high-confidence answer request with small/medium complexity.
  const DA_HIGH_CONF = 0.5; // relaxed from 0.7 — brain-classified deliverable="answer" is already
  // a strong signal that this is a read-only Q&A. 0.7 threshold would miss
  // turns where confidence ∈ [0.5, 0.7) but deliverable is clearly an answer
  // (e.g. single-line Q like "giải thích dòng này" → conf 0.55, right to skip tools).
  // Sprint-plan execution: the orchestrator deliberately pipes a locked plan
  // through processMessageFn. It MUST keep write tools and MUST be treated as
  // a code deliverable regardless of how the classifier tags the long plan text.
  // The council's own per-phase execution envelope (plan-execution.ts) hits the
  // same branch via COUNCIL_PLAN_EXECUTION_MARKER — see its module doc. Both
  // sources go through the shared `isPlanExecution` predicate (layer6-output.ts)
  // that tool-engine's output-budget floor and layer4's FLOW directive also use.
  const planExecution = isPlanExecution(ctx.raw);
  if (planExecution) {
    ctx = {
      ...ctx,
      directAnswer: false,
      deliverableKind: "code",
      // Ensure we do not silently downgrade to quick; standard keeps the full
      // toolset and advisory FLOW directive, heavy would force a plan-review gate
      // that conflicts with executing an already-reviewed sprint plan.
      modelDepthTier: ctx.modelDepthTier ?? "standard",
    };
  } else if (
    ctx.deliverableKind === "answer" &&
    ctx.confidence >= DA_HIGH_CONF &&
    ctx.complexitySize?.size !== "large"
  ) {
    ctx = { ...ctx, directAnswer: true };
  }

  // Discovery automation shares the budget; actual human answers pause it.
  // External-scope turns (not about this repo) skip the repo scan entirely.
  if (isDiscoveryEnabled() && ctx.intentKind !== "chitchat" && ctx.scopeKind !== "external") {
    options?.signal?.throwIfAborted();
    options?.onPhase?.("discovery", "start");
    const { runDiscovery } = await import("./discovery.js");
    const discoveryStart = Date.now();
    try {
      const l1Result = {
        taskType: ctx.taskType,
        confidence: ctx.confidence,
        complexity: (ctx._intentTrace?.complexity ?? "low") as "low" | "medium" | "high",
        domain: ctx.domain,
        outputStyle: ctx.outputStyle,
        intentKind: ctx.intentKind ?? null,
      };
      const discovery = await runDiscovery(
        ctx.raw,
        l1Result,
        process.cwd(),
        options?.interactionHandler ?? null,
        ctx.sessionId ?? null,
        options?.clarificationProposer ?? null,
        options?.recentTurnsSummary ?? null,
      );
      options?.signal?.throwIfAborted();
      ctx = { ...ctx, _discoveryResult: discovery };
      if (discovery.interviewed && discovery.accepted) {
        // Build prefix with both the structured summary and the raw interview transcript
        const transcriptLines =
          discovery.interviewTranscript.length > 0
            ? "\n[Discovery Interview]\n" +
              discovery.interviewTranscript.map((qa) => `Q: ${qa.question}\nA: ${qa.answer}`).join("\n")
            : "";
        const discoveryPrefix = [
          `[Discovery] Intent: ${discovery.intentStatement}`,
          `[Discovery] Outcome: ${discovery.outcome}`,
          discovery.scope.length > 0 ? `[Discovery] Scope: ${discovery.scope.join(", ")}` : "",
          discovery.feasibilityWarnings.length > 0
            ? `[Discovery] Warnings: ${discovery.feasibilityWarnings.join("; ")}`
            : "",
          transcriptLines,
        ]
          .filter(Boolean)
          .join("\n");
        ctx = { ...ctx, enriched: `${discoveryPrefix}\n\n${ctx.enriched}` };
      }
      if (!discovery.accepted) {
        return { ...ctx, enriched: ctx.raw, fallbackReason: "discovery-cancelled" };
      }
    } catch (err) {
      console.error("[Agent:discovery] runDiscovery failed — continuing with L1 result only", err);
      options?.signal?.throwIfAborted();
    } finally {
      if (!options?.signal?.aborted) options?.onPhase?.("discovery", "end");
    }
    timings.push({ name: "discovery", ms: Date.now() - discoveryStart });
  }

  if (ctx.taskType !== null) {
    await timed("layer2-personality", layer2Personality);
    await timed("layer2_5-ponytail", layer2_5Ponytail);
    // Issue #2: meta-analysis turns used to skip layer3 (EE recall) + layer5
    // (context) to cut overhead — but that starved exactly the self-evaluation
    // turns where behavioral/principle recall matters most. Run the full
    // sequence for every taskType-bearing turn now. In the live (interactive)
    // path there is no pipeline timeout (see runPipeline), and each EE layer is
    // internally timeout-bounded, so meta turns just carry the same EE budget as
    // a normal turn.
    await timed("layer3-ee-injection", (current) => layer3EeInjection(current, options?.deferRecallReminder));
    await timed("layer4-flow-structuring", layer4Flow);
    await timed("layer5-context-enrichment", layer5Context);
    if (isMetaAnalysisPrompt(ctx.raw)) {
      // Issue #4 (targeted complement): surface the elided tool-artifacts
      // RELEVANT to this meta question. Defers to layer3 — it only fires when
      // layer3's fixed-query checkpoint arm surfaced no checkpoint block.
      await timed("ee-meta-artifacts", surfaceCompactionArtifacts);
    }
  } else {
    for (const { timingName } of SKIPPED_LAYERS) {
      timings.push({ name: timingName, ms: 0 });
    }
    ctx = {
      ...ctx,
      layers: [
        ...ctx.layers,
        ...SKIPPED_LAYERS.map(({ deltaName }) => ({
          name: deltaName,
          applied: false,
          delta: "skipped:null-taskType",
        })),
      ],
    };
  }

  // Felt-experience routing: a first-person "cảm nhận trong CLI / are you
  // blind?" question gets the live session-experience snapshot so the agent
  // answers from what actually happened to it this session — not by reading the
  // compaction/PIL source. Runs REGARDLESS of taskType: such questions often
  // classify to null (not a coding task), and gating it behind the taskType
  // branch silently skipped it on exactly those prompts. Narrow (gated on
  // isSelfExperiencePrompt) so non-experience turns add no layer.
  if (isSelfExperiencePrompt(ctx.raw)) {
    await timed("session-experience", async (c) => injectSessionExperience(c));
  }

  await timed("layer6-output", layer6Output);
  // Every turn, whichever layers ran: the reply-language nudge is host-owned
  // (reply-language.ts), not static contract text.
  ctx = applyReplyLanguageNudge(ctx);

  const suffixCharsMatch = ctx.layers.find((l) => l.name === "output-optimization")?.delta?.match(/chars=(\d+)/);
  const suffixChars = suffixCharsMatch ? parseInt(suffixCharsMatch[1], 10) : 0;

  const enrichmentCharsAdded = Math.max(0, ctx.enriched.length - ctx.raw.length);

  ctx = {
    ...ctx,
    metrics: {
      totalMs: Date.now() - pipelineStart,
      layerTimings: timings,
      inputChars: ctx.raw.length,
      outputChars: ctx.enriched.length,
      suffixInstructionTokens: Math.round(suffixChars / 4),
      enrichmentTokensAdded: Math.round(enrichmentCharsAdded / 4),
    },
  };

  // Best-effort PIL budget log — attributes prompt-size growth to each layer.
  // Fire-and-forget; never await on the hot path.
  options?.signal?.throwIfAborted();
  appendPilLog({
    ts: pipelineStart,
    sessionId: ctx.sessionId ?? null,
    taskType: ctx.taskType ?? null,
    domain: ctx.domain ?? null,
    confidence: ctx.confidence ?? 0,
    rawChars: ctx.raw.length,
    enrichedChars: ctx.enriched.length,
    totalDeltaChars: ctx.enriched.length - ctx.raw.length,
    totalMs: Date.now() - pipelineStart,
    layers: layerSnapshots,
    fallbackReason: ctx.fallbackReason ?? null,
    intentDetection: ctx._intentTrace ?? null,
  }).catch((err) => {
    logEeFailure("pil.pipeline.logInteraction", classifyEeError(err), err);
    return undefined;
  });

  return ctx;
}

export interface PipelineOptions {
  signal?: AbortSignal;
  /** Layer boundaries/failures for the caller's progress and durable breadcrumbs. */
  onPhase?: (name: string, state: "start" | "end" | "error", error?: string) => void;
  flowPhase?: string | null;
  resumeDigest?: string | null;
  activeRunId?: string | null;
  sessionId?: string | null;
  /** The foreground turn owns the reminder, so this enrichment only records debt. */
  deferRecallReminder?: boolean;
  interactionHandler?: import("./discovery-types.js").DiscoveryInteractionHandler | null;
  /**
   * Optional LLM classifier fallback used by Layer 1 Pass 4 when the EE brain
   * (pilContext) returns null or low confidence. Caller constructs this with
   * `createLlmClassifier(providerFactory, modelId)` from `llm-classify.ts` so
   * PIL stays ignorant of provider-factory wiring.
   */
  llmFallback?: import("./llm-classify.js").LlmClassifyFn;
  /**
   * Optional model-driven clarification proposer for interactive discovery.
   * When provided (by orchestrator), runDiscovery will ask the actual task model
   * to generate the interview questions based on raw + CLI enrichment so far.
   * Mirrors the llmFallback closure pattern so PIL stays ignorant of provider wiring.
   */
  clarificationProposer?: import("./discovery-types.js").ModelClarificationProposer;
  /**
   * Summary of recent conversation history. Passed to the model-driven clarification
   * proposer so it can semantically detect follow-up intents and avoid asking for
   * context that was already established in prior turns.
   */
  recentTurnsSummary?: string | null;
  /**
   * Depth of the run already in flight (FLOW STATE.md → Depth), supplied by the
   * orchestrator. Forwarded to layer1 so a continuation utterance inherits the
   * in-flight depth instead of being re-scored in isolation.
   */
  priorDepthTier?: "quick" | "standard" | "heavy" | null;
}

export async function runPipeline(raw: string, options?: PipelineOptions): Promise<PipelineContext> {
  // Bump the per-session turn counter BEFORE any pipeline work so discovery
  // can distinguish first-turn (full interview) from follow-ups (skip).
  // Safe to call with null sessionId — bumpSessionTurn no-ops in that case.
  bumpSessionTurn(options?.sessionId ?? null);

  const fallback: PipelineContext = {
    raw,
    enriched: raw,
    taskType: null,
    domain: null,
    confidence: 0,
    outputStyle: null,
    tokenBudget: DEFAULT_TOKEN_BUDGET,
    metrics: null,
    layers: [],
    flowPhase: options?.flowPhase ?? null,
    resumeDigest: options?.resumeDigest ?? null,
    activeRunId: options?.activeRunId ?? null,
    sessionId: options?.sessionId ?? null,
    fallbackReason: null,
  };
  const startedAt = Date.now();
  const phases: string[] = [];
  let finished = false;
  const onPhase: NonNullable<PipelineOptions["onPhase"]> = (name, state, error) => {
    if (finished) return;
    if (state === "start") phases.push(name);
    else {
      const index = phases.lastIndexOf(name);
      if (index >= 0) phases.splice(index, 1);
    }
    try {
      options?.onPhase?.(name, state, error);
    } catch (err) {
      console.error(`[pil] phase observer failed (${name}/${state}): ${(err as Error).message}`);
    }
  };
  try {
    const interactive = !!options?.interactionHandler && isDiscoveryEnabled();
    const result = await withPilExecutionBudget(
      async (budget) => {
        const bounded: PipelineOptions = { ...options, signal: budget.signal, onPhase };
        if (options?.llmFallback) {
          bounded.llmFallback = (prompt, opts) => options.llmFallback!(prompt, { ...opts, signal: budget.signal });
        }
        if (options?.clarificationProposer) {
          bounded.clarificationProposer = (input) =>
            options.clarificationProposer!({ ...input, signal: budget.signal });
        }
        if (options?.interactionHandler) {
          bounded.interactionHandler = {
            askQuestion: (question) =>
              budget.waitForUser(async () => {
                onPhase("user-answer", "start");
                const answer = await options.interactionHandler!.askQuestion(question);
                budget.signal.throwIfAborted();
                onPhase("user-answer", "end");
                return answer;
              }),
          };
        }
        return runLayers({ ...fallback }, bounded);
      },
      pipelineTimeoutMs(interactive),
      options?.signal,
    );
    const parse = PipelineContextSchema.safeParse(result);
    if (!parse.success) {
      const validated: PipelineContext = {
        ...fallback,
        fallbackReason: `schema-reject:${parse.error.issues[0]?.path?.join(".") ?? "unknown"}`,
      } as PipelineContext;
      setPilLastResult(validated);
      return validated;
    }
    setPilLastResult(result);
    return result;
  } catch (err) {
    const activePhase = phases.at(-1);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[pil] pipeline failed (${activePhase ?? "setup"}): ${message}`, {
      sessionId: options?.sessionId ?? null,
    });
    // Close nested discovery/user-answer markers too; otherwise the next
    // turn can inherit an orphaned open phase from this cancelled preparation.
    for (const phase of [...phases].reverse()) onPhase(phase, "error", message);
    options?.signal?.throwIfAborted();
    const reason =
      err instanceof PilTimeoutError
        ? "pipeline-timeout"
        : err instanceof Error
          ? `exception:${err.name}`
          : "exception:unknown";
    const failed = {
      ...fallback,
      fallbackReason: reason,
      fallbackPhase: activePhase ?? "setup",
      fallbackDurationMs: Math.max(0, Date.now() - startedAt),
    } as PipelineContext;
    setPilLastResult(failed);
    return failed;
  } finally {
    finished = true;
  }
}
