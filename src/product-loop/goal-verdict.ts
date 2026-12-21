/** Parse and validate model output for the goal check. */
import { logger } from "../utils/logger.js";
import type { GoalContradiction } from "./goal-contradiction-gate.js";

// ─── the verdict ─────────────────────────────────────────────────────────────

const VERDICT_FENCE_LABEL = "goal-check";

interface RawVerdict {
  verdict?: unknown;
  contradictions?: unknown;
  rationale?: unknown;
}

export interface GoalVerdict {
  verdict: "aligned" | "contradicts";
  contradictions: GoalContradiction[];
  rationale: string;
}

function asText(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normalizeContradictions(raw: unknown): GoalContradiction[] {
  if (!Array.isArray(raw)) return [];
  const out: GoalContradiction[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const why = item.trim();
      if (why) out.push({ goal: "", change: "", why, evidenced: false });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const goal = asText(rec.goal);
    const change = asText(rec.change);
    const why = asText(rec.why);
    if (!goal && !change && !why) continue;
    out.push({ goal, change, why, evidenced: goal.length > 0 && change.length > 0 });
  }
  return out;
}

/**
 * Parse the judge's structured verdict, or `null`.
 *
 * `null` means "no verdict" and the caller MUST treat it as a flag, never as an
 * approval — the same contract as `extractStructuredVerdict` in
 * `src/workflow/verdict-schema.ts`. This is a separate implementation only because
 * that one is bound to the plan-council's schema; the extraction strategy
 * (labelled fence → any fence → bare object, last-wins) is deliberately the
 * same, since the model is told to reason first and emit the block last.
 */
export function extractGoalVerdict(raw: string): GoalVerdict | null {
  if (!raw || !raw.trim()) return null;
  for (const candidate of verdictCandidates(raw)) {
    let parsed: RawVerdict;
    try {
      parsed = JSON.parse(candidate) as RawVerdict;
    } catch (err) {
      logger.debug("orchestrator", "[goal-verdict] parse candidate verdict failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      // Not JSON — try the next candidate. Every candidate failing yields null,
      // which the caller turns into a flag, so nothing is swallowed here.
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const verdict = asText(parsed.verdict).toLowerCase();
    if (verdict !== "aligned" && verdict !== "contradicts") continue;
    const contradictions = normalizeContradictions(parsed.contradictions);
    // A "contradicts" verdict with an empty list names nothing actionable; the
    // rationale is preserved as the single contradiction so the opinion is not
    // dropped, and it is marked unevidenced.
    if (verdict === "contradicts" && contradictions.length === 0) {
      const why = asText(parsed.rationale) || "the judge reported a contradiction but named none";
      contradictions.push({ goal: "", change: "", why, evidenced: false });
    }
    return { verdict, contradictions, rationale: asText(parsed.rationale) };
  }
  return null;
}

/** Fenced blocks (labelled first, then any), then bare objects — each last-wins. */
function verdictCandidates(raw: string): string[] {
  const labelled: string[] = [];
  const otherFences: string[] = [];
  const fence = /```([a-zA-Z0-9_+-]+)?[^\S\n]*\n([\s\S]*?)\n?```/g;
  for (const m of raw.matchAll(fence)) {
    const label = (m[1] ?? "").toLowerCase();
    const body = (m[2] ?? "").trim();
    if (!body) continue;
    if (label === VERDICT_FENCE_LABEL) labelled.push(body);
    else otherFences.push(body);
  }
  return [...labelled.reverse(), ...otherFences.reverse(), ...findBareObjects(raw).reverse()];
}

/** Top-level `{...}` substrings, string-aware so braces inside quotes don't count. */
function findBareObjects(raw: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== "{") {
      i += 1;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let esc = false;
    let j = i;
    for (; j < raw.length; j += 1) {
      const ch = raw[j] as string;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          out.push(raw.slice(i, j + 1));
          break;
        }
      }
    }
    i = j >= raw.length ? j : j + 1;
  }
  return out;
}
