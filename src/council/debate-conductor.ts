import { randomUUID } from "node:crypto";
import type { CouncilQuestionOption, CouncilStanceRow, StreamChunk } from "../types/index.js";
import { getIsolatedTaskDeadlineMs, withDeadlineRace } from "../utils/llm-deadline.js";
import { ABSOLUTE_MAX_ROUNDS, absoluteMaxRounds, roundOfCeiling } from "./debate-budget.js";
import type { DebateStance, IsolatedTaskRunner, QuestionResponder } from "./types.js";

/**
 * B5 leader-conductor visibility. Default ON; opt out with
 * MUONROI_LEADER_CONDUCTOR=0 (fallback = pre-B5 behavior, no directive/verdict
 * messages — keeps headless/legacy transcripts unchanged).
 */
export function leaderConductorEnabled(): boolean {
  return process.env.MUONROI_LEADER_CONDUCTOR !== "0";
}

/**
 * B4 leader auto-remedy. When pinned criteria remain unmet at the round budget's
 * end, the leader auto-extends toward them (up to the hard ceiling) instead of
 * stopping at the initial plan — "done = all criteria met", ceiling is a managed
 * budget. Default ON under the conductor; opt out with
 * MUONROI_COUNCIL_AUTO_REMEDY=0 (fallback = only leader-requested extensions).
 */
export function leaderAutoRemedyEnabled(): boolean {
  return leaderConductorEnabled() && process.env.MUONROI_COUNCIL_AUTO_REMEDY !== "0";
}

/**
 * #3 — grounding-verify pass. When a debate ends with weak evidence density
 * (< GROUNDING_VERIFY_THRESHOLD, i.e. debaters barely tagged any [CONFIRMED]/
 * [REFUTED] claims — the common case since each debater is capped at
 * stepCountIs(2)), an isolated explore sub-agent verifies the load-bearing
 * claims against the codebase and emits authoritative tags that raise the
 * density metric council uses for confidence. Default ON when an isolated-task
 * bridge is wired; opt out with MUONROI_COUNCIL_GROUNDING_VERIFY=0.
 */
export function groundingVerifyEnabled(): boolean {
  return process.env.MUONROI_COUNCIL_GROUNDING_VERIFY !== "0";
}

/** Density below which the grounding-verify pass fires (weak grounding). */
export const GROUNDING_VERIFY_THRESHOLD = 0.3;

/**
 * #3 — run an isolated explore sub-agent that fact-checks the debate's
 * load-bearing claims and emits `[CONFIRMED via file:line]` / `[REFUTED via …]`
 * tags (the exact shape `countCitations` recognises). Returns the tagged output
 * on success, or "" on any failure (caller only folds it in when it actually
 * raised the citation count).
 */
export async function runGroundingVerify(
  runIsolatedTask: IsolatedTaskRunner,
  model: string,
  problemStatement: string,
  exchangeText: string,
  traceCb: (t: string) => void,
  /**
   * T-obs (fix round 1, M6) — how the verifier ended: "ok" (output returned),
   * "empty" (succeeded, no output) or "failed" (reported failure or threw).
   * Both non-ok cases still return "", so callers that only read the text are
   * unchanged.
   */
  onOutcome?: (outcome: "ok" | "empty" | "failed") => void,
): Promise<string> {
  traceCb(`[grounding-verify] isolated explore sub-agent via ${model}`);
  const claims = exchangeText.length > 6000 ? `${exchangeText.slice(0, 6000)}\n…[truncated]` : exchangeText;
  const prompt =
    `You are grounding-checking a council debate — verify its load-bearing FACTUAL claims against evidence.\n\n` +
    `## Debate question\n${problemStatement}\n\n` +
    `## Debaters' claims\n${claims}\n\n` +
    `## Instructions\n` +
    `Pick the up-to-5 most decision-relevant factual claims and check EACH against THIS repository's code ` +
    `(grep/read files) and web sources if available. For every claim you check, emit exactly one inline tag in ` +
    `this precise format:\n` +
    `  [CONFIRMED via <file:line or URL>] — evidence supports the claim\n` +
    `  [REFUTED via <file:line or URL>] — evidence contradicts the claim\n` +
    `  [UNVERIFIED] — you genuinely could not find evidence\n` +
    `Return a compact "## Grounding Check" list: one line per checked claim, each restating the claim in ≤15 ` +
    `words followed by its tag. Do NOT restate the whole debate or add opinions. Prefer [CONFIRMED]/[REFUTED] ` +
    `with a real citation over [UNVERIFIED].`;
  try {
    const result = await withDeadlineRace(
      () =>
        runIsolatedTask({
          agent: "explore",
          description: `Council grounding-verify: ${problemStatement.slice(0, 50)}`,
          prompt,
          modelId: model,
        }),
      getIsolatedTaskDeadlineMs(),
      "council-grounding-verify",
    );
    if (result.success && result.output?.trim()) {
      onOutcome?.("ok");
      return result.output.trim();
    }
    onOutcome?.(result.success ? "empty" : "failed");
    traceCb(`[grounding-verify] produced nothing: ${result.error ?? "no output"}`);
    return "";
  } catch (err) {
    onOutcome?.("failed");
    traceCb(`[grounding-verify] threw: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

/**
 * B4: does auto-remedy want to extend the budget this round? True while pinned
 * criteria remain unmet AND progress is still being made (a new criterion was
 * met within the last 2 rounds). A stuck debate (roundsSinceProgress ≥ 2) returns
 * false so the ceiling isn't burned chasing a criterion that isn't moving.
 */
export function autoRemedyWantsExtend(pinnedUnmet: number, roundsSinceProgress: number): boolean {
  return pinnedUnmet > 0 && roundsSinceProgress < 2;
}

/**
 * Defect (b) — coverage extension. Default ON under the conductor; opt out with
 * MUONROI_COUNCIL_COVERAGE_EXTEND=0.
 */
export function coverageExtensionEnabled(): boolean {
  return leaderConductorEnabled() && process.env.MUONROI_COUNCIL_COVERAGE_EXTEND !== "0";
}

/**
 * How many rounds a coverage miss buys. ONE, once per debate.
 *
 * Defence of the bound. Zero engagement is a COVERAGE failure, not an argument
 * deadlock: nobody has taken the criterion yet, so a single directed round is
 * the smallest thing that can change the observation, and it is also the largest
 * thing worth spending. If a whole round aimed squarely at the criterion still
 * ends with every seat null, the panel structurally cannot reach it (wrong
 * lenses, or it is only closable after the debate) and further rounds buy
 * nothing — the same reasoning `autoRemedyWantsExtend` already uses when it
 * refuses to chase a stuck criterion. Capping at one grant per debate also fixes
 * the worst case at exactly +1 round no matter how many criteria are untouched,
 * because the extra round is aimed at all of them at once.
 */
export const COVERAGE_EXTEND_ROUNDS = 1;

/**
 * Pinned criteria that NO panelist has spoken to, from the leader's own
 * per-criterion stance map.
 *
 * Conservative by construction, because acting on this spends a round:
 *   - a criterion already met, or marked `deferred` (closable only after the
 *     debate), is never reported — more debate cannot help either one;
 *   - a row with no roster columns is never reported;
 *   - and if the leader emitted NO marks anywhere in the round, nothing is
 *     reported at all. `buildStanceRows` renders both "the leader said nobody
 *     spoke" and "the leader's model omitted the stances field" as an all-null
 *     row; requiring at least one mark somewhere in the round is what separates
 *     evidence of silence from absence of evidence.
 */
export function zeroEngagementCriteria(rows: readonly CouncilStanceRow[], deferred: readonly boolean[]): number[] {
  const leaderGradedStances = rows.some((r) => Object.values(r.stances).some((m) => m !== null));
  if (!leaderGradedStances) return [];
  const out: number[] = [];
  rows.forEach((r, i) => {
    if (r.met || deferred[i] === true) return;
    const marks = Object.values(r.stances);
    if (marks.length === 0) return;
    if (marks.every((m) => m === null)) out.push(i);
  });
  return out;
}

/**
 * B4: the diagnostic closing-remedy line for a debate that ended with unmet
 * pinned criteria — distinguishes a stuck criterion (needs evidence/rescope)
 * from a genuine ceiling hit (needs a higher budget) from an ordinary early
 * stop, so the leader's final word is an actionable next move, not a shrug.
 */
export function diagnoseUnmetRemedy(opts: {
  stuck: boolean;
  atCeiling: boolean;
  effectiveCeiling: number;
  roundsSinceProgress: number;
  /**
   * Defect (b) — the coverage extension has already been spent and criteria are
   * STILL untouched. "Re-run with a bigger budget" is then a lie: a round aimed
   * squarely at them changed nothing, so the panel's lenses do not reach them
   * and only a different panel or a narrower scope can. Optional so existing
   * callers and their pinned strings are unaffected.
   */
  coverageExhausted?: boolean;
}): string {
  if (opts.coverageExhausted) {
    return (
      `no panelist argued these even after a round aimed at them — the panel's lenses do not ` +
      `reach them, so re-run with a stance that owns this ground, or drop them from the criteria.`
    );
  }
  if (opts.stuck) {
    return (
      `these made no progress across the last ${opts.roundsSinceProgress} rounds — ` +
      `they likely need external evidence (research) or a narrower scope, not more debate.`
    );
  }
  if (opts.atCeiling) {
    return (
      `the debate hit its ${opts.effectiveCeiling}-round ceiling with these open — ` +
      `re-run with a higher round budget or split the scope.`
    );
  }
  return `re-run with an extended round budget or a narrower scope to close them.`;
}

/** Extra rounds a user "extend" grants — can push past effectiveCeiling, never past ABSOLUTE_MAX_ROUNDS. */
const ESCALATION_EXTEND_ROUNDS = 2;

/**
 * B4 interactive escalation. When the debate is about to stop with pinned
 * criteria unmet AND auto-remedy can't help (stuck / at ceiling), hand the
 * decision to the user instead of silently synthesizing a partial outcome.
 * Default ON under the conductor; opt out with MUONROI_COUNCIL_ESCALATE=0
 * (fallback = diagnostic closing verdict only, no askcard).
 */
export function leaderEscalationEnabled(): boolean {
  return leaderConductorEnabled() && process.env.MUONROI_COUNCIL_ESCALATE !== "0";
}

/**
 * B4: should we interrupt to ask the user at this stop boundary? True only when
 * pinned criteria remain unmet AND the leader can no longer self-remedy — it is
 * stuck (no progress for ≥2 rounds) or has hit the round ceiling. While progress
 * is still being made under the ceiling, auto-remedy handles it silently and we
 * don't nag the user.
 */
export function escalationWanted(opts: { pinnedUnmet: number; stuck: boolean; atCeiling: boolean }): boolean {
  return opts.pinnedUnmet > 0 && (opts.stuck || opts.atCeiling);
}

/**
 * B4: the three escalation choices. When the debate is already at the absolute
 * safety ceiling, the "extend" option degrades to a disabled-looking accept
 * (label says so) — we never let the user push past ABSOLUTE_MAX_ROUNDS.
 */
export function buildEscalationOptions(unmetCount: number, atAbsoluteMax: boolean): CouncilQuestionOption[] {
  const noun = `${unmetCount} unmet criteri${unmetCount === 1 ? "on" : "a"}`;
  return [
    atAbsoluteMax
      ? {
          label: "Extend (unavailable — at hard ceiling)",
          description: `The debate already reached the ${ABSOLUTE_MAX_ROUNDS}-round safety ceiling; more rounds aren't allowed. Picking this accepts the outcome as-is.`,
          value: "escalate_accept",
          kind: "choice" as const,
        }
      : {
          label: `Extend ${ESCALATION_EXTEND_ROUNDS} more rounds`,
          description: `Push past the round budget to keep working the ${noun}.`,
          value: "escalate_extend",
          kind: "choice" as const,
        },
    {
      label: "Accept as-is",
      description: `Proceed to synthesis with the ${noun} noted as open.`,
      value: "escalate_accept",
      kind: "choice" as const,
    },
    {
      label: "Narrow the scope",
      description: "Stop and re-scope — synthesis notes the open criteria for a narrower follow-up.",
      value: "escalate_rescope",
      kind: "choice" as const,
    },
  ];
}

/**
 * B4: emit the escalation askcard and resolve the user's choice. Yields the
 * council_question chunk (rendered by the same consumer as clarifier/post-debate
 * askcards), awaits the responder, echoes the choice, and returns the decision.
 * `grantedRounds` is pre-computed here (bounded by ABSOLUTE_MAX_ROUNDS) so the
 * caller only mutates loop state. Any unmatched / empty answer is treated as
 * "accept" — never a silent hang.
 */
export async function* runEscalationPrompt(opts: {
  respondToQuestion: QuestionResponder;
  openCriteria: string[];
  pinnedUnmet: number;
  stuck: boolean;
  atAbsoluteMax: boolean;
  currentMax: number;
}): AsyncGenerator<StreamChunk, { action: "extend" | "accept" | "rescope"; grantedRounds: number }, unknown> {
  const { respondToQuestion, openCriteria, pinnedUnmet, stuck, atAbsoluteMax, currentMax } = opts;
  const noun = `${pinnedUnmet} criteri${pinnedUnmet === 1 ? "on" : "a"}`;
  const openList = openCriteria.join("; ");
  const questionId = randomUUID();
  yield {
    type: "council_question" as const,
    content: `**Debate stalled with ${noun} still unmet.**\n> Open: ${openList}`,
    councilQuestion: {
      questionId,
      // Reuse the existing post-debate phase — same askcard renderer, no new UI.
      phase: "post-debate" as const,
      question:
        `The debate reached its ${stuck ? "progress limit" : "round ceiling"} with ${noun} still unmet. ` +
        `How do you want to proceed?`,
      context: `Open criteria: ${openList}`,
      isRequired: false,
      options: buildEscalationOptions(pinnedUnmet, atAbsoluteMax),
      defaultIndex: 0,
    },
  } as StreamChunk;

  let answer = "";
  try {
    answer = (await respondToQuestion(questionId))?.trim() ?? "";
  } catch (err) {
    // A failed responder must not hang or crash the debate — treat as accept and
    // log so a broken UI channel is diagnosable (No-Silent-Catch).
    console.error(`[council] escalation responder failed — accepting outcome as-is: ${(err as Error)?.message}`, {
      questionId,
      stack: (err as Error)?.stack?.split("\n").slice(0, 3),
    });
    answer = "";
  }
  // U1 — consume once, right after the answer settles (success or the
  // caught-error fallback above). Reused by the bare "↳ <choice>" echoes
  // below — this card reuses `phase: "post-debate"` to ride the same UI
  // renderer as the post-debate card, so it is subject to the same
  // duplicate-echo defect (project_askcard_transcript_qa_pairing). The
  // "extend" branch's own line is NOT gated by this — it reports
  // `grantedRounds`/the new round ceiling, information the UI's paired
  // question+answer record does not have, so it is not a literal duplicate.
  const answeredByCard = respondToQuestion.wasAnsweredByCard?.(questionId) ?? false;

  if (answer === "escalate_extend" && !atAbsoluteMax) {
    // `absoluteMaxRounds()` is Infinity inside `/ideal` (user decision: no limits).
    const newMax = Math.min(absoluteMaxRounds(), currentMax + ESCALATION_EXTEND_ROUNDS);
    const grantedRounds = Math.max(0, newMax - currentMax);
    if (grantedRounds > 0) {
      yield {
        type: "content",
        content: `\n> User extended debate by ${grantedRounds} round${grantedRounds === 1 ? "" : "s"} (now ${roundOfCeiling(newMax, absoluteMaxRounds())}) — pushing past the budget to close the open criteria.\n`,
      };
      return { action: "extend", grantedRounds };
    }
    // No headroom left even though the option showed — fall through to accept.
  }
  if (answer === "escalate_rescope") {
    if (!answeredByCard) {
      yield {
        type: "content",
        content: `\n  ↳ Narrow the scope — ending the debate; synthesis will note the open criteria for a re-scoped follow-up.\n`,
      };
    }
    return { action: "rescope", grantedRounds: 0 };
  }
  if (!answeredByCard) {
    yield {
      type: "content",
      content: `\n  ↳ Accepted the current outcome with ${noun} open.\n`,
    };
  }
  return { action: "accept", grantedRounds: 0 };
}

/** One-line criterion label for directive/verdict bodies. */
export function shortCriterion(c: string, max = 64): string {
  const t = c.trim().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * B5: build the leader's pre-round DIRECTIVE body — the round goal plus the
 * criteria still unmet going into this round. `metSoFar` is the prior round's
 * aligned criteriaMet (empty before round 1 → everything is unmet).
 */
export function buildLeaderDirective(round: number, criteria: string[], metSoFar: boolean[], focus?: string): string {
  const pending = criteria.filter((_, i) => !metSoFar[i]);
  const lines: string[] = [];
  const trimmedFocus = focus?.trim();
  lines.push(
    trimmedFocus
      ? `Focus: ${trimmedFocus}`
      : round === 1
        ? "Establish concrete evidence for every outcome criterion."
        : "Drive the remaining criteria to done.",
  );
  if (pending.length > 0) {
    // One criterion per line (bulleted) rather than a single "; "-joined blob.
    // The joined form produced a ~300-char logical line (5 criteria × ~56 chars)
    // that word-wrapped into a dense, unreadable block overflowing the round-
    // summary card and the leader directive bubble — the "loạn/không rõ ràng"
    // the user reported. A vertical list reads cleanly and wraps per-criterion.
    lines.push(`Unmet (${pending.length}/${criteria.length}):`);
    for (const c of pending) lines.push(`  • ${shortCriterion(c, 72)}`);
  } else {
    lines.push("All criteria met so far — pressure-test the weakest before closing.");
  }
  return lines.join("\n");
}

/**
 * B5: build the leader's post-round VERDICT body — per-criterion ✓/○ against the
 * pinned outcome, the leader's reason, and the focus it hands to the next round.
 */
export function buildLeaderVerdict(criteria: string[], met: boolean[], reason: string, nextFocus?: string): string {
  const metCount = met.filter(Boolean).length;
  const lines: string[] = [`${metCount}/${criteria.length} criteria met — ${reason.trim()}`];
  criteria.forEach((c, i) => {
    lines.push(`${met[i] ? "✓" : "○"} ${shortCriterion(c, 56)}`);
  });
  const nf = nextFocus?.trim();
  if (nf && metCount < criteria.length) lines.push(`→ Next: ${nf}`);
  return lines.join("\n");
}

/**
 * Format a speaker list as newline-joined "Name — lens" rows for the composing
 * placeholder (A: live debate preview). Prefers the concrete `focus`, falls back
 * to the one-sentence `lens`, then to bare name. Dedups identical rows so a
 * speaker in multiple pairs renders once. Returns undefined when nothing useful
 * is available so the UI falls back to label-only.
 */
export function formatSpeakerRoster(list: Array<{ stance?: DebateStance; model: string }>): string | undefined {
  const rows: string[] = [];
  for (const s of list) {
    const name = s.stance?.name ?? s.model;
    const angle = s.stance?.focus?.trim() || s.stance?.lens?.trim();
    const row = angle ? `${name} — ${angle}` : name;
    if (row && !rows.includes(row)) rows.push(row);
  }
  return rows.length > 0 ? rows.join("\n") : undefined;
}

export function countCitations(text: string): number {
  const matches = text.match(/\[(REFUTED|CONFIRMED) via [^\]]+\]/g);
  return matches?.length ?? 0;
}

export function countUnverified(text: string): number {
  const matches = text.match(/\[UNVERIFIED[^\]]*\]/g);
  return matches?.length ?? 0;
}

/**
 * Evidence density = verified / (verified + unverified).
 *
 * Previous definition was `citations / total-sentences`, which fundamentally
 * couldn't exceed ~0.05 because most debate sentences are not citable claims
 * (opinions, transitions, questions). Session ea13da132dec hit "Low
 * confidence 0.00" despite having 2 real [CONFIRMED via web_fetch] tags
 * because they were drowned in ~700 sentences of debate prose.
 *
 * New definition only counts claims that participants explicitly FLAGGED as
 * needing evidence — either by verifying them ([CONFIRMED]/[REFUTED]) or by
 * marking them unverified ([UNVERIFIED:…]). This measures how much of the
 * debate's own factual claim-tagging was actually backed up.
 *
 * If participants tagged zero claims, density is 0 — no evidence awareness
 * shown, low confidence is correct. This biases participants (via the
 * EVIDENCE_RULE prompt) to either verify or explicitly mark unverified.
 */
export function computeEvidenceDensity(text: string): number {
  const cited = countCitations(text);
  const unverified = countUnverified(text);
  const totalTagged = cited + unverified;
  if (totalTagged === 0) return 0;
  return cited / totalTagged;
}
