import { z } from "zod";
import type { CouncilWarning } from "../ee/council-bridge.js";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { withDeadlineRace, withTimeoutSignal } from "../utils/llm-deadline.js";
import { logger } from "../utils/logger.js";
import { type CouncilExperienceMode, getProviderStallTimeoutMs } from "../utils/settings.js";
import { reportDegraded } from "./degraded.js";
import { tracedGenerate } from "./llm.js";
import { buildDebatePlanPrompt } from "./prompts.js";
import { differentiateOverlappingStances } from "./stance-overlap.js";
import type {
  ClarifiedSpec,
  CouncilDegradedSink,
  CouncilLLM,
  DebatePlan,
  DebateStance,
  IntentKind,
  OutputSection,
  OutputShape,
} from "./types.js";
import { coerceIntentKind } from "./types.js";

const FALLBACK_PLAN: DebatePlan = {
  intentSummary: "(planner unavailable — using generic stances)",
  stances: [
    { name: "Primary Analyst", lens: "Address the success criteria with concrete reasoning." },
    { name: "Critical Reviewer", lens: "Stress-test claims, surface missing evidence, identify risks." },
  ],
  outputShape: {
    kind: "decision",
    sections: [
      { key: "agreed", heading: "Agreed", prompt: "points participants converged on", shape: "list" },
      { key: "tradeoffs", heading: "Trade-offs", prompt: "real trade-offs identified", shape: "list" },
      { key: "recommendation", heading: "Recommendation", prompt: "decisive verdict", shape: "text" },
    ],
    guardrails: ["Be evidence-grounded; flag any claim that lacks support."],
  },
};

// ── Zod schemas mirroring DebatePlan interface ───────────────────────────────

// STRICT-COMPATIBLE on purpose. The OpenAI Responses `json_schema` format is sent
// with `strict: true`, which rejects any object whose `required` does not list
// every property. Captured on the wire (codex backend, once the request streamed):
//   400 invalid_json_schema "Invalid schema for response_format 'response': In
//   context=('properties','stances','items'), 'required' is required to be
//   supplied and to be an array including every key in properties. Missing 'focus'."
// So nothing here is `.optional()` / `.default()`: absent values are `nullable`
// (the model emits null) and bounds are not expressed in the schema. Range
// clamping and defaults live in sanitizeStances / sanitizeSections / the
// plannedRounds clamp below, which already treat null/missing as "not provided".

const DebateStanceSchema = z.object({
  name: z.string(),
  lens: z.string(),
  focus: z.string().nullable(),
});

const OutputSectionSchema = z.object({
  key: z.string(),
  heading: z.string(),
  prompt: z.string(),
  shape: z.enum(["list", "text", "objectList"]),
});

const DebatePlanSchema = z.object({
  intentSummary: z.string(),
  stances: z.array(DebateStanceSchema),
  outputShape: z.object({
    kind: z.string(),
    sections: z.array(OutputSectionSchema),
    guardrails: z.array(z.string()),
  }),
  plannedRounds: z.number().int().nullable(),
});

/** Exported for the strict-compatibility test only. @internal */
export const __testDebatePlanSchema = DebatePlanSchema;

// ── planDebate ────────────────────────────────────────────────────────────────

/**
 * Helper: for implementation_plan debates, guarantee at least one Product/User-side
 * voice in the roster. Engineering-only rosters (Architect/Cost/Skeptic/Researcher)
 * historically inflate scope — see session f1cec5324716 where "tạo todo app"
 * became a multi-tenant SaaS plan. The system prompt already asks the planner to
 * include such a stance, but we still post-check in case the planner ignored it.
 */
const PRODUCT_VOICE_PATTERNS = /(product\s*owner|user\s*advocate|customer|mvp\s*skeptic|user\s*proxy)/i;
const PRODUCT_LENS_PATTERNS = /(user\s+need|scope|v1|over[-\s]?build|day\s*1|would.*pay|ship.*tomorrow)/i;

function hasProductStance(stances: readonly DebateStance[]): boolean {
  return stances.some((s) => PRODUCT_VOICE_PATTERNS.test(s.name) || PRODUCT_LENS_PATTERNS.test(s.lens));
}

function ensureProductStance(plan: DebatePlan): DebatePlan {
  if (plan.outputShape.kind !== "implementation_plan") return plan;
  if (hasProductStance(plan.stances)) return plan;
  const productStance: DebateStance = {
    name: "Product Owner",
    lens:
      "What does the user actually need on day 1, and what are we over-building? " +
      "Challenge every actionItem that doesn't directly serve the user's stated prompt; " +
      "push enterprise/multi-tenant/scalability work to v2 unless the prompt explicitly requires it.",
    focus: "scope discipline & MVP cut-line",
  };
  return { ...plan, stances: [...plan.stances, productStance] };
}

/** Helper: inject Experience Auditor stance into a plan, depending on mode. */
function injectAuditorStance(
  plan: DebatePlan,
  eeWarnings: CouncilWarning[] | undefined,
  experienceMode: CouncilExperienceMode | undefined,
): DebatePlan {
  // CQ-14: Auto-add Experience Auditor stance when EE returns >= 1 warning and mode != off
  if (!eeWarnings || eeWarnings.length < 1 || experienceMode === "off") return plan;
  const auditorStance: DebateStance = {
    name: "Experience Auditor",
    lens: "Challenge all claims against known past mistakes and principles recorded in the experience brain.",
    focus: eeWarnings
      .map((w) => w.text)
      .join("; ")
      .slice(0, 300),
  };
  const stances = [...plan.stances];
  // advisory: append as 3rd voice; enforcing: replace last generic stance
  if (experienceMode === "enforcing" && stances.length >= 2) {
    stances[stances.length - 1] = auditorStance;
  } else {
    stances.push(auditorStance);
  }
  return { ...plan, stances };
}

/**
 * PIL task types whose deliverable is understanding/evaluation of something that
 * already exists — never a build. The user asked to assess, not to implement.
 */
const ANALYSIS_TASK_TYPES = new Set<string>(["analyze"]);

function isAnalysisTaskType(taskType?: string): boolean {
  return !!taskType && ANALYSIS_TASK_TYPES.has(taskType);
}

/**
 * Deterministic backstop for post-debate drift (session c4f78752a316).
 *
 * PIL is the authoritative intent classifier. When it says the request is
 * analysis/evaluation, the leader LLM must not be allowed to silently reshape the
 * debate into an `implementation_plan` — that shape makes the post-debate AskCard
 * default to "implement" (build it) via pickPostDebateRecommendation, which is
 * the wrong next step for a request that only wanted an assessment.
 *
 * The prompt already asks the leader to honor the intent (soft), but LLMs drift;
 * this coerces a drifted shape back to "evaluation" so the synthesis stays the
 * deliverable and the default action becomes save_exit. Non-implementation shapes
 * are left untouched.
 */
function enforceAnalysisIntentShape(plan: DebatePlan, taskType?: string): DebatePlan {
  if (!isAnalysisTaskType(taskType)) return plan;
  if (plan.outputShape.kind !== "implementation_plan") return plan;
  logger.info(
    "orchestrator",
    `[debate-planner] PIL taskType=${taskType} (analysis) but leader chose implementation_plan; ` +
      "coercing outputShape.kind→evaluation to honor analysis intent",
  );
  return { ...plan, outputShape: { ...plan.outputShape, kind: "evaluation" } };
}

/**
 * Defect (a) — two seats on the same ground. The planner prompt asks for
 * distinct lenses and `sanitizeStances` never checked, so run mttwpmu8ee5b
 * seated a Researcher and a Cost-Controller who opened with the same claim and
 * a panel of four argued three positions. This narrows the subsumed seat's lens
 * (never drops the seat) and LOGS the overlap so it is visible rather than
 * inferred from the transcript afterwards. See src/council/stance-overlap.ts.
 */
function differentiateOverlaps(plan: DebatePlan): DebatePlan {
  const { stances, overlaps } = differentiateOverlappingStances(plan.stances);
  if (overlaps.length === 0) return plan;
  for (const o of overlaps) {
    logger.warn(
      "orchestrator",
      `[debate-planner] stance overlap (${o.kind}): "${plan.stances[o.subsumedIndex]?.name}" adds nothing over ` +
        `"${plan.stances[o.coveredByIndex]?.name}"${o.shared.length ? ` on ${o.shared.join("/")}` : ""}; ` +
        "narrowing its lens so the seat still contributes",
    );
  }
  return { ...plan, stances };
}

export async function* planDebate(
  spec: ClarifiedSpec,
  leaderModelId: string,
  llm: CouncilLLM,
  eeWarnings?: CouncilWarning[], // CQ-13: experience snippets to seed prompt
  experienceMode?: CouncilExperienceMode, // CQ-14: controls Experience Auditor injection
  taskType?: string, // CQ-11: task type from PIL (e.g. "architecture", "bugfix")
  complexityTier?: string, // CQ-11: complexity tier from PIL (e.g. "heavy", "medium", "light")
  signal?: AbortSignal, // user-abort signal — threaded into the structured attempt
  onDegraded?: CouncilDegradedSink, // F3 — receives a `plan_debate` entry when FALLBACK_PLAN is used
): AsyncGenerator<StreamChunk, DebatePlan, unknown> {
  const eeSnippets = eeWarnings?.map((w) => w.text).filter(Boolean) ?? [];
  const { system: baseSystem, prompt } = buildDebatePlanPrompt(spec);

  // Every return path funnels through here: auditor + product-stance injection,
  // plus the deterministic analysis-intent backstop (applied first so a coerced
  // shape doesn't get a spurious product stance injected for it). The overlap
  // pass runs LAST, so the injected seats are checked against the planner's too.
  const finalizePlan = (plan: DebatePlan): DebatePlan =>
    differentiateOverlaps(
      ensureProductStance(injectAuditorStance(enforceAnalysisIntentShape(plan, taskType), eeWarnings, experienceMode)),
    );

  // Build calibration context from PIL metadata
  const pilCalibration: string[] = [];
  if (taskType) pilCalibration.push(`Task type: ${taskType}`);
  if (complexityTier) pilCalibration.push(`Complexity tier: ${complexityTier} — calibrate debate depth accordingly`);

  let system = baseSystem;
  if (pilCalibration.length > 0) {
    system += `\n\n## Task Context (from PIL)\n${pilCalibration.join("\n")}`;
  }
  // Hard intent lock (steers stances AND shape). PIL already classified this as
  // analysis; the deterministic backstop in finalizePlan enforces it regardless,
  // but steering the leader here keeps the whole roster/synthesis on-intent.
  if (isAnalysisTaskType(taskType)) {
    system +=
      `\n\n## INTENT LOCK (authoritative)\n` +
      `PIL classified this request as ANALYSIS/EVALUATION (taskType=${taskType}). The user wants to ` +
      `understand and assess what ALREADY exists — not to build anything. ` +
      `outputShape.kind MUST be "evaluation" or "investigation" — NEVER "implementation_plan". ` +
      `Do NOT propose building, implementing, scaffolding, or "I'll spec that in vN". ` +
      `Stances must be analyst/critic/investigator voices, not implementers.`;
  }
  if (eeSnippets.length > 0) {
    system += `\n\n## Experience Warnings (from brain)\nNote these past mistakes when designing debate stances:\n${eeSnippets.map((s) => `- ${s}`).join("\n")}`;
  }
  // Ecosystem framing — stances + output sections should center on optimal
  // use of existing BB / Muonroi.* packages, not greenfield analysis.
  try {
    const { shouldApplyEcosystemBias, buildEcosystemDebateContext } = await import(
      "../product-loop/discovery-ecosystem.js"
    );
    if (shouldApplyEcosystemBias({ cwd: process.cwd() })) {
      system += `\n\n${buildEcosystemDebateContext()}`;
    }
  } catch (err) {
    // Graceful — ecosystem framing is optional; never block debate planning.
    logger.debug("orchestrator", "debate planner ecosystem context failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // F3 — why the debate ends up on FALLBACK_PLAN (last failure wins).
  let fallbackCause: unknown;

  // Attempt 1: schema-validated structured output over the STREAMING transport
  // (`llm.generateStructured`). A non-stream `generateObject` 400'd on the codex
  // backend ("Stream must be set to true") on every plan, and also lacked the
  // council runtime options (stage + `council:<session>:<model>` cache key). The
  // council LLM owns the factory registration (OAuth-aware, registered only when
  // none exists), the runtime resolution and the stall watchdog.
  try {
    if (!llm.generateStructured) {
      throw new Error("council llm has no structured-output support");
    }
    const generateStructured = llm.generateStructured.bind(llm);

    // Bound attempt-1: a wedged provider response here would freeze the whole
    // council/loop silently. On timeout this rejects → caught below → retry
    // (guarded) → fallback plan. The user-abort signal is combined in so an Esc
    // during planning aborts it.
    const { signal: timedSignal, cleanup: cleanupTimeout } = withTimeoutSignal(signal, getProviderStallTimeoutMs());
    const object = await withDeadlineRace(
      () => generateStructured(leaderModelId, system, prompt, DebatePlanSchema, timedSignal),
      getProviderStallTimeoutMs() + 5_000,
      "plan_debate",
      signal,
    ).finally(() => cleanupTimeout());

    // Validate with existing sanitize helpers for normalization
    const stances = sanitizeStances(object.stances);
    const outputShape = sanitizeShape(object.outputShape);
    if (stances.length >= 2 && outputShape) {
      const rawPlanned = object.plannedRounds;
      const plannedRounds =
        typeof rawPlanned === "number" && Number.isFinite(rawPlanned)
          ? Math.max(1, Math.min(5, Math.floor(rawPlanned)))
          : undefined;
      const plan: DebatePlan = {
        intentSummary: object.intentSummary || "(no intent summary provided)",
        stances,
        outputShape,
        plannedRounds,
      };
      return finalizePlan(plan);
    }
    // Invalid even with schema — fall through to retry with a sanitize-failure message
    throw new Error("Sanitize check failed: stances.length < 2 or outputShape is null");
  } catch (structuredErr) {
    // generateObject failed (or sanitize check failed) — retry once with schema error feedback
    // T-15-07: Slice error to 200 chars to prevent prompt blowout from verbose Zod errors
    const structured = describeError(structuredErr);
    const schemaFeedback = structured.message;
    fallbackCause = new Error(`retry returned no usable plan; first attempt: ${structured.message}`);
    logger.warn("orchestrator", "[council/plan_debate] structured attempt failed, retrying with schema feedback", {
      leaderModelId,
      ...structured,
    });
    const retryPrompt =
      prompt +
      `\n\nSchema validation failed: ${schemaFeedback.slice(0, 200)}. Output valid JSON matching the required schema.`;

    try {
      const retryRaw = yield* tracedGenerate(llm, {
        phase: "plan_debate",
        label: "Planning debate (retry with schema feedback)",
        modelId: leaderModelId,
        system,
        prompt: retryPrompt,
        maxTokens: 1500,
      });
      const retryParsed = parsePlan(retryRaw);
      if (retryParsed) return finalizePlan(retryParsed);
      logger.error("orchestrator", "[council/plan_debate] retry returned no usable plan, using the fallback plan", {
        leaderModelId,
        rawHead: retryRaw.slice(0, 200),
      });
    } catch (retryErr) {
      fallbackCause = retryErr;
      const described = describeError(retryErr);
      logger.error("orchestrator", "[council/plan_debate] retry failed, using the fallback plan", {
        leaderModelId,
        ...described,
      });
      yield {
        type: "content",
        content: `[Debate planning retry failed: ${described.message}]\n`,
      };
    }
  }

  // All attempts exhausted — return fallback
  reportDegraded(onDegraded, "plan_debate", fallbackCause);
  return finalizePlan(FALLBACK_PLAN);
}

function parsePlan(raw: string): DebatePlan | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const obj = JSON.parse(match[0]) as Partial<DebatePlan>;

    const stances = sanitizeStances(obj.stances);
    if (stances.length < 2) return null;

    const outputShape = sanitizeShape(obj.outputShape);
    if (!outputShape) return null;

    const rawPlanned = (obj as { plannedRounds?: unknown }).plannedRounds;
    const plannedRounds =
      typeof rawPlanned === "number" && Number.isFinite(rawPlanned)
        ? Math.max(1, Math.min(5, Math.floor(rawPlanned)))
        : undefined;

    return {
      intentSummary:
        typeof obj.intentSummary === "string" && obj.intentSummary.trim()
          ? obj.intentSummary.trim()
          : "(no intent summary provided)",
      stances,
      outputShape,
      plannedRounds,
    };
  } catch (err) {
    // Malformed JSON from the leader: the caller retries, then falls back.
    logger.debug("orchestrator", "debate plan parse failed", {
      error: err instanceof Error ? err.message : String(err),
      rawChars: raw.length,
    });
    return null;
  }
}

function sanitizeStances(raw: unknown): DebateStance[] {
  if (!Array.isArray(raw)) return [];
  const out: DebateStance[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const lens = typeof obj.lens === "string" ? obj.lens.trim() : "";
    if (!name || !lens) continue;
    const focus = typeof obj.focus === "string" && obj.focus.trim() ? obj.focus.trim() : undefined;
    out.push({ name, lens, focus });
    if (out.length >= 4) break;
  }
  return out;
}

function sanitizeShape(raw: unknown): OutputShape | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const sections = sanitizeSections(obj.sections);
  if (sections.length === 0) return null;
  const guardrails = Array.isArray(obj.guardrails)
    ? obj.guardrails.filter((g): g is string => typeof g === "string" && g.trim().length > 0).map((g) => g.trim())
    : [];
  return {
    // Type-level drift guard (bugs bab91d29/5c18d1d5/12d3022b): the leader LLM may
    // emit any string here; coerceIntentKind bounds it to IntentKind so a drifted
    // value can never reach the post-debate continuation switch as a raw string.
    kind: coerceIntentKind(obj.kind) as IntentKind,
    sections,
    guardrails,
  };
}

function sanitizeSections(raw: unknown): OutputSection[] {
  if (!Array.isArray(raw)) return [];
  const out: OutputSection[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === "string" ? obj.key.trim() : "";
    const heading = typeof obj.heading === "string" ? obj.heading.trim() : "";
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    if (!key || !heading) continue;
    const shapeRaw = typeof obj.shape === "string" ? obj.shape.trim() : "list";
    const shape: OutputSection["shape"] =
      shapeRaw === "text" ? "text" : shapeRaw === "objectList" ? "objectList" : "list";
    out.push({ key, heading, prompt: prompt || heading.toLowerCase(), shape });
  }
  return out;
}
