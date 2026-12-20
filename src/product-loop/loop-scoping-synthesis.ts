/**
 * The scoping synthesis of runLoopDriver: scan the repo's layout convention,
 * build the ProductSpec prompt, call the leader, parse the completion (one
 * compact retry when it does not parse), or bail with a closed phase.
 */
import { phaseError } from "../council/phase-events.js";
import { extractJsonObject } from "../council/planner.js";
import type { ClarifiedSpec, DebateState } from "../council/types.js";
import { DEFAULT_TOKEN_BUDGET, truncateToBudget } from "../pil/budget.js";
import type { StreamChunk } from "../types/index.js";
import { formatLayoutConvention, type LayoutConvention, scanLayoutConvention } from "./layout-convention.js";
import { type LoopDriverEnv, logLoopEvent, type StepOutcome } from "./loop-driver-env.js";
import type { ProductSpec } from "./types.js";

/**
 * Parse the scoping-synthesis completion into a ProductSpec.
 *
 * Uses the SAME string/escape-aware scanner the council synthesizer already
 * relies on (`extractJsonObject`, src/council/planner.ts) instead of a greedy
 * `/\{[\s\S]*\}/` match. Two things the regex could not do:
 *
 *  - It cannot tell "the model ignored the format" from "the completion was CUT
 *    OFF at the provider's output ceiling" — opposite failures needing opposite
 *    retries (ask for LESS vs ask again).
 *  - On a truncated object it still matches first-`{`..last-`}` and hands
 *    JSON.parse a fragment, which throws.
 *
 * Measured on run `mtmrm9c667d4` (interaction_logs 2026-09-04T09:55:29.507Z):
 * `step-3.5-flash` returned exactly 4096 output tokens — its ceiling — and the
 * object was cut mid-string, so `JSON.parse` threw `Unterminated string` and
 * the whole /ideal run ended there.
 */
function parseProductSpec(raw: string): { spec: ProductSpec | null; truncated: boolean; error: string | null } {
  const { json, truncated } = extractJsonObject(raw);
  if (!json) {
    return {
      spec: null,
      truncated,
      error: truncated
        ? "JSON object was cut off before it closed (provider output ceiling)"
        : "completion contained no JSON object",
    };
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { spec: null, truncated, error: "parsed JSON was not an object" };
    }
    return { spec: parsed as ProductSpec, truncated: false, error: null };
  } catch (err) {
    return { spec: null, truncated, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function* synthesizeProductSpec(
  env: LoopDriverEnv,
  args: {
    clarifiedSpec: ClarifiedSpec;
    debateState: DebateState;
    resolvedDebateSummary: string;
    scopingPhaseStartMs: number;
  },
): AsyncGenerator<StreamChunk, StepOutcome<{ spec: ProductSpec; layoutConvention: LayoutConvention | null }>, unknown> {
  const { ctx, leaderModelId } = env;
  const { clarifiedSpec, debateState, resolvedDebateSummary, scopingPhaseStartMs } = args;
  // S7 — ground the spec in the repo's OWN observed layout, the same
  // evidence sprint-runner.ts already gives the per-sprint planner
  // (scanLayoutConvention, ~sprint-runner.ts:1677). Prompt text alone
  // is not enough by itself (see spec-layout-check.ts for the
  // deterministic post-check in loop-scoping-persist.ts), but the spec was being synthesized
  // BLIND to this evidence at all — on a .NET repo whose real convention
  // is `src/src/<Name>` + `src/tests/<Name>.Tests`, a spec proposing
  // `src/<Name>` matches neither observed root.
  // ADDITION ONLY, and only when a convention was actually observed:
  // when `layoutConvention` is null the block below is "" and
  // `synthesisPrompt` is byte-identical to before this change (pinned
  // by scoping-layout-convention.test.ts).
  let layoutConvention: LayoutConvention | null = null;
  try {
    layoutConvention = await scanLayoutConvention(ctx.cwd);
  } catch (err) {
    console.error(
      `[loop-driver] layout-convention scan failed for "${ctx.cwd}": ${err instanceof Error ? err.message : String(err)}`,
      err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
    );
  }
  const layoutConventionBlock = layoutConvention
    ? `${truncateToBudget(formatLayoutConvention(layoutConvention), DEFAULT_TOKEN_BUDGET)}\nfolderStructure MUST follow this observed convention, not an invented path. If a solution/workspace index is listed above, a new project MUST be registered in it.`
    : "";

  // Synthesize ProductSpec
  const synthesisPrompt = `Synthesize a ProductSpec JSON based on the following:
Idea: ${ctx.idea}
Clarified Spec: ${JSON.stringify(clarifiedSpec)}
Debate Summary: ${resolvedDebateSummary || debateState.runningSummary}
Research Findings: ${debateState.researchFindings ?? "N/A"}
${layoutConventionBlock}
Output ONLY a JSON object matching this interface:
interface ProductSpec {
  idea: string;
  persona: string;
  mvp: string[];
  phase2: string[];
  architecture: string;
  ioContract: string;
  folderStructure: string;
  sprintEstimate: number;
  costEstimate: number;
}
`;
  // The scoping phase's only LLM call. Wrapped so a provider hang/
  // timeout leaves a council_error audit row instead of swallowing the
  // session into silence (the failure mode session 8a35be hit).
  let rawSpec: string;
  try {
    rawSpec = await ctx.llm.generate(
      leaderModelId,
      "You are a Product Owner synthesizing a technical specification.",
      synthesisPrompt,
    );
    yield {
      type: "council_status",
      councilStatus: {
        statusId: `scoping-${ctx.runId}`,
        state: "done",
        phase: "synthesis",
        label: "Spec synthesized",
        elapsedMs: Date.now() - scopingPhaseStartMs,
      },
    } as StreamChunk;
  } catch (err) {
    yield {
      type: "council_status",
      councilStatus: {
        statusId: `scoping-${ctx.runId}`,
        state: "error",
        phase: "synthesis",
        label: "Spec synthesis failed",
        elapsedMs: Date.now() - scopingPhaseStartMs,
        errorMessage: err instanceof Error ? err.message : String(err),
      },
    } as StreamChunk;
    logLoopEvent(ctx, "council_error", {
      phase: "scoping",
      stage: "synthesis-llm",
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Date.now() - scopingPhaseStartMs,
    });
    throw err;
  }
  let parsedSpec = parseProductSpec(rawSpec);
  if (!parsedSpec.spec) {
    // Attempt 1 did not parse. Mirror the recovery the council
    // synthesizer already proved out (src/council/planner.ts:96-155):
    // announce it, then retry ONCE asking for a SMALLER object. Repeating
    // the same oversized request cannot fix a completion that was cut off
    // at the provider's output ceiling — it truncates identically.
    logLoopEvent(ctx, "council_error", {
      phase: "scoping",
      stage: "synthesis-parse",
      attempt: 1,
      truncated: parsedSpec.truncated,
      error: parsedSpec.error ?? "unparseable",
      rawSpecExcerpt: rawSpec.slice(0, 800),
      severity: "warn",
    });
    yield {
      type: "content",
      content: `\n> Spec synthesis attempt 1 did not parse (${
        parsedSpec.truncated ? "output cut off at the provider's ceiling" : "no parseable JSON object"
      }). Retrying once with a compact prompt…\n`,
    } as StreamChunk;
    const retrySystem =
      "You are a Product Owner synthesizing a technical specification.\n\n" +
      "## Retry directive\n" +
      "Your previous attempt did not parse. Emit ONLY the JSON object — no preamble, no code fence, " +
      "no commentary after it — and keep it SMALL: every string at most 200 characters, `mvp` and " +
      "`phase2` at most 3 entries each. Completing the JSON object matters more than covering every point.";
    try {
      const retryRaw = await ctx.llm.generate(leaderModelId, retrySystem, synthesisPrompt);
      rawSpec = retryRaw;
      parsedSpec = parseProductSpec(retryRaw);
    } catch (err) {
      // Retry itself failed (provider error/abort). Keep attempt 1's
      // parse verdict and fall through to the announced bail below.
      logLoopEvent(ctx, "council_error", {
        phase: "scoping",
        stage: "synthesis-retry-llm",
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - scopingPhaseStartMs,
      });
    }
  }

  if (!parsedSpec.spec) {
    const detail = `Spec synthesis produced no parseable ProductSpec after 2 attempts (${
      parsedSpec.error ?? "unparseable"
    }).`;
    logLoopEvent(ctx, "council_error", {
      phase: "scoping",
      stage: "synthesis-parse",
      attempt: 2,
      truncated: parsedSpec.truncated,
      error: parsedSpec.error ?? "unparseable",
      rawSpecExcerpt: rawSpec.slice(0, 800),
    });
    // Close `loop:scoping`. Without this the phase stays `state:"active"`
    // for the rest of the process and the run's last observable signal is
    // "synthesis in progress" — indistinguishable from a hang to anything
    // driving the TUI. That is exactly what run mtmrm9c667d4 looked like:
    // a council_error row in the DB and nothing at all on the wire.
    yield phaseError({
      phaseId: "loop:scoping",
      kind: "synthesis",
      label: "Scoping & Synthesis",
      startedAt: scopingPhaseStartMs,
      errorMessage: detail,
    });
    return {
      kind: "end",
      result: { runId: ctx.runId, stage: "error", success: false, reason: "failed_to_synthesize_spec", detail },
    };
  }

  return { kind: "next", spec: parsedSpec.spec, layoutConvention };
}
