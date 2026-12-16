import { writeFileSync } from "node:fs";
import { formatCouncilCostLine } from "../council/cost.js";
import { degradedPhases, hasDegradingStep } from "../council/degraded.js";
import { resolvePlanCouncilLeader } from "../council/leader.js";
import type { CouncilBudgetStop, CouncilCost, CouncilDegradedStep } from "../council/types.js";
import { planningArtifact } from "./paths.js";
import { extractStructuredVerdict, VERDICT_OUTPUT_CONTRACT } from "./verdict-schema.js";
import { buildVerifyContextBundle } from "./verify-context.js";
import {
  buildVerifyDebateTopic,
  buildVerifyPerspectivePrompt,
  type VerifyPerspective,
  verifyPerspectivesForDepth,
} from "./verify-council-prompts.js";

export type VerifyVerdict = "pass" | "revise" | "block";

export interface VerifyCouncilResult {
  skipped: boolean;
  verdict: VerifyVerdict;
  concerns: string[];
  verifyCouncilPath?: string;
  leaderModelId?: string;
  verdictSource: "structured" | "heuristic-fallback" | "parse-failed" | "degraded";
  /** FC3 — `Council cost: $X.XX (cache Y%)` (+ budget stop) when the council reported its spend. */
  costLine?: string;
  /** FC3 — optional steps the council budget skipped. NOT degraded. */
  budgetStop?: CouncilBudgetStop;
}

export interface VerifyCouncilOpts {
  cwd: string;
  sessionModelId: string;
  depth: string;
  evidence?: string;
  diff?: string;
  /** Host-recorded evidence of the run's finished workers (rendered separately from `evidence`). */
  hostEvidence?: string;
  runPerspectiveFn?: (prompt: string, p: VerifyPerspective) => Promise<string>;
  /** A `{synthesis, degraded}` result carries the council record's fallbacks (F3); a string = not degraded. */
  runDebate?: (
    topic: string,
    synthesisOutputContract?: string,
  ) => Promise<
    string | { synthesis: string; degraded?: CouncilDegradedStep[]; cost?: CouncilCost; budgetStop?: CouncilBudgetStop }
  >;
  abortSignal?: AbortSignal;
}

/** approve → pass; else the worst verdict wins (block > revise). */
function mergeVerdict(verdicts: ("approve" | "revise" | "block")[]): VerifyVerdict {
  if (verdicts.some((v) => v === "block")) return "block";
  if (verdicts.some((v) => v === "revise")) return "revise";
  return "pass";
}

function writeArtifact(
  cwd: string,
  verdict: VerifyVerdict,
  concerns: string[],
  leaderModelId: string,
  source: string,
): string {
  const path = planningArtifact(cwd, "VERIFY-COUNCIL.md");
  const content = [
    "# VERIFY-COUNCIL",
    "",
    `verdict: ${verdict}`,
    `leader: \`${leaderModelId}\``,
    `verdictSource: ${source}`,
    "",
    "## Concerns",
    concerns.length ? concerns.map((c) => `- ${c}`).join("\n") : "- (none)",
  ].join("\n");
  writeFileSync(path, content, "utf8");
  return path;
}

/**
 * Independent council adjudication of an implementation against its plan.
 * Runs ONLY after the deterministic test floor passes (caller's contract).
 * Never silently approves: a missing structured verdict forces "revise".
 */
export async function runVerifyCouncil(opts: VerifyCouncilOpts): Promise<VerifyCouncilResult> {
  opts.abortSignal?.throwIfAborted();
  const perspectives = verifyPerspectivesForDepth(opts.depth);
  if (perspectives.length === 0) {
    return { skipped: true, verdict: "pass", concerns: [], verdictSource: "structured" };
  }

  const bundle = buildVerifyContextBundle(opts.cwd, {
    depth: opts.depth,
    evidence: opts.evidence,
    diff: opts.diff,
    hostEvidence: opts.hostEvidence,
  });
  const leader = await resolvePlanCouncilLeader(opts.sessionModelId);

  // ---- Debate path (production: runCouncilV2 synthesis) ----
  if (opts.runDebate) {
    let synthesis = "";
    let degradedSteps: CouncilDegradedStep[] = [];
    let spend: { costLine?: string; budgetStop?: CouncilBudgetStop } = {};
    try {
      const out = await opts.runDebate(buildVerifyDebateTopic(bundle), VERDICT_OUTPUT_CONTRACT);
      synthesis = (typeof out === "string" ? out : out?.synthesis) ?? "";
      degradedSteps = typeof out === "string" ? [] : (out?.degraded ?? []);
      if (typeof out !== "string" && out) {
        const costLine = formatCouncilCostLine(out.cost, out.budgetStop);
        spend = { ...(costLine ? { costLine } : {}), ...(out.budgetStop ? { budgetStop: out.budgetStop } : {}) };
      }
    } catch (err) {
      console.error(`[flow] verify-council debate failed: ${(err as Error).message}`);
    }
    opts.abortSignal?.throwIfAborted();
    const parsed = extractStructuredVerdict(synthesis, { degraded: degradedSteps });
    // F3 I3 — a degraded council (leader control steps fell back to defaults)
    // is never a verify pass: rerun required. Its own concerns stay visible.
    if (hasDegradingStep(degradedSteps)) {
      const phases = degradedPhases(degradedSteps);
      console.error(`[flow] verify council degraded (${phases.join(", ")}) — not a pass; rerun required`);
      const concerns = [
        `Verify council DEGRADED: ${phases.join(", ")} — leader control steps fell back to defaults; its ${parsed?.verdict ?? "missing"} verdict is not a pass. Rerun required.`,
        ...(parsed?.concerns.map(String) ?? []),
      ];
      const path = writeArtifact(opts.cwd, "revise", concerns, leader.modelId, "degraded");
      return {
        skipped: false,
        verdict: "revise",
        concerns,
        verifyCouncilPath: path,
        leaderModelId: leader.modelId,
        ...spend,
        verdictSource: "degraded",
      };
    }
    if (!parsed) {
      const concerns = ["Verify council leader emitted no structured verdict — forcing revision."];
      const path = writeArtifact(opts.cwd, "revise", concerns, leader.modelId, "parse-failed");
      return {
        skipped: false,
        verdict: "revise",
        concerns,
        verifyCouncilPath: path,
        leaderModelId: leader.modelId,
        ...spend,
        verdictSource: "parse-failed",
      };
    }
    const verdict = mergeVerdict([parsed.verdict]);
    const concerns = parsed.concerns.map(String);
    const path = writeArtifact(opts.cwd, verdict, concerns, leader.modelId, "structured");
    return {
      skipped: false,
      verdict,
      concerns,
      verifyCouncilPath: path,
      leaderModelId: leader.modelId,
      ...spend,
      verdictSource: "structured",
    };
  }

  // ---- Perspective path (parallel sub-agents; tests use this) ----
  if (!opts.runPerspectiveFn) {
    // No runner at all — cannot adjudicate; conservatively pass (deterministic floor already gated).
    return { skipped: true, verdict: "pass", concerns: [], verdictSource: "structured" };
  }
  const runFn = opts.runPerspectiveFn;
  const results = await Promise.all(
    perspectives.map(async (p) => {
      try {
        const raw = await runFn(buildVerifyPerspectivePrompt(p, bundle), p);
        const parsed = extractStructuredVerdict(raw);
        if (!parsed) {
          console.error(`[flow] verify-council perspective ${p.id} emitted no structured verdict — forcing revise`);
          return {
            verdict: "revise" as const,
            concerns: [`${p.id}: no structured verdict (parse failed)`],
            parseFailed: true,
          };
        }
        return { verdict: parsed.verdict, concerns: parsed.concerns.map(String), parseFailed: false };
      } catch (err) {
        console.error(`[flow] verify-council perspective ${p.id} failed: ${(err as Error).message}`);
        return {
          verdict: "revise" as const,
          concerns: [`${p.id}: perspective error — ${(err as Error).message}`],
          parseFailed: true,
        };
      }
    }),
  );
  opts.abortSignal?.throwIfAborted();
  const verdict = mergeVerdict(results.map((r) => r.verdict));
  const concerns = results.flatMap((r) => r.concerns);
  const anyParseFailed = results.some((r) => r.parseFailed);
  const source = anyParseFailed ? "parse-failed" : "structured";
  const path = writeArtifact(opts.cwd, verdict, concerns, leader.modelId, source);
  return {
    skipped: false,
    verdict,
    concerns,
    verifyCouncilPath: path,
    leaderModelId: leader.modelId,
    verdictSource: source,
  };
}
