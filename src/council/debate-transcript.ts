/** Cap on the size of a single archived position. Anything longer is
 * trimmed and reported via `length`. Mirrors the goal of keeping the
 * follow-up memory record small enough to be reloaded cheaply. */
const ARCHIVE_EXCERPT_CHARS = 400;

// ── B2: the leader's judging bundle ──────────────────────────────────────────
//
// The judge was handed `exchangeLogs.flat().slice(-8)` and nothing else — a tail,
// not a view of the debate. Every panelist got `runningSummary` (the LLM-condensed
// state of rounds 1..N-1) via buildFollowupPrompt; the one participant grading the
// run did not. So evidence that satisfied a criterion in round 2 was invisible by
// round 4, and the verdict regressed for a reason that had nothing to do with the
// debate.
//
// Sizing, against numbers already in this repo rather than taste: council caps a
// single assembled context payload at MAX_CONTEXT_CHARS = 32_000 (context.ts:144)
// and the mechanical debate summary at TOTAL_CHARS = 16_000 (debate-summary.ts:22).
// The judging bundle is held under both at 6_000 (summary) + 18_000 (verbatim
// window) = 24_000 chars ≈ 6k est tokens by this repo's chars/4 estimator
// (CLAUDE.md → "The metered gate"), i.e. ~12k real provider tokens — a bounded
// add per round on a call that was previously unbounded in chars.
const LEADER_SUMMARY_CHARS = 6_000;
const LEADER_EXCHANGE_WINDOW_CHARS = 18_000;
/**
 * Today's window, kept as a FLOOR. The char budget extends the view backwards
 * from here; it must never shrink it, or a debate with long turns would hand the
 * judge less evidence than it gets today.
 */
const LEADER_MIN_TAIL_CHUNKS = 8;

/**
 * Assemble what the leader judges on: the condensed state of the debate so far
 * plus the widest verbatim tail that fits the char budget.
 *
 * Pure and total — it never throws — so the caller's fail-open path is only ever
 * needed for a fault in its own inputs.
 */
export function buildLeaderEvidenceBundle(opts: {
  /** Exchange chunks, oldest → newest. */
  exchanges: readonly string[];
  /** LLM-condensed state through the previous round; "" / undefined on round 1. */
  runningSummary?: string;
  minTailChunks?: number;
  maxExchangeChars?: number;
  maxSummaryChars?: number;
}): string {
  const minTail = opts.minTailChunks ?? LEADER_MIN_TAIL_CHUNKS;
  const maxExchange = opts.maxExchangeChars ?? LEADER_EXCHANGE_WINDOW_CHARS;
  const maxSummary = opts.maxSummaryChars ?? LEADER_SUMMARY_CHARS;

  const chunks = opts.exchanges.filter((c) => typeof c === "string" && c.trim().length > 0);
  // Floor first: exactly what the judge sees today, never less.
  const floorStart = Math.max(0, chunks.length - minTail);
  const picked = chunks.slice(floorStart);
  let used = picked.reduce((n, c) => n + c.length + 2, 0);
  // Then widen backwards while the budget allows.
  for (let i = floorStart - 1; i >= 0; i--) {
    const cost = chunks[i].length + 2;
    if (used + cost > maxExchange) break;
    picked.unshift(chunks[i]);
    used += cost;
  }
  const omitted = chunks.length - picked.length;

  const summaryRaw = (opts.runningSummary ?? "").trim();
  const summary =
    summaryRaw.length > maxSummary ? `${summaryRaw.slice(0, maxSummary)}\n[… summary truncated]` : summaryRaw;

  const parts: string[] = [];
  if (summary) {
    parts.push(`### Discussion state so far (condensed, all earlier rounds)\n${summary}`);
  }
  if (picked.length > 0) {
    const header =
      omitted > 0
        ? `### Recent exchanges, verbatim (${picked.length} shown, ${omitted} earlier turn(s) covered by the condensed state above)`
        : `### Exchanges, verbatim (complete)`;
    parts.push(`${header}\n${picked.join("\n\n")}`);
  }
  return parts.join("\n\n");
}

export function makeExcerpt(text: string): { excerpt: string; length: number } {
  const trimmed = text.trim();
  return {
    excerpt: trimmed.length > ARCHIVE_EXCERPT_CHARS ? `${trimmed.slice(0, ARCHIVE_EXCERPT_CHARS)}…` : trimmed,
    length: trimmed.length,
  };
}

/**
 * Emit the observe-only `council-turn-length` harness event for one fully-assembled
 * speaker turn (opening statement or discussion turn). Reports char + word count so
 * a harness can measure council verbosity per role/model/round — NO truncation, NO
 * behaviour change. Best-effort: a no-op when the agent runtime is absent (normal
 * user mode) or the event kind is filtered out (MUONROI_HARNESS_EVENTS). Uses the
 * same globalThis.__muonroiAgentRuntime emitter as sprint-runner.ts.
 */
export function emitCouncilTurnLength(args: {
  role: string;
  round: number;
  text: string;
  model: string;
  correlationId: string;
}): void {
  try {
    const ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    if (!ar || typeof ar.emitEvent !== "function") return;
    const trimmed = args.text.trim();
    ar.emitEvent({
      t: "event",
      kind: "council-turn-length",
      role: args.role,
      round: args.round,
      charCount: trimmed.length,
      wordCount: trimmed.length === 0 ? 0 : trimmed.split(/\s+/).filter(Boolean).length,
      model: args.model,
      correlationId: args.correlationId,
    });
  } catch (err) {
    // Observe-only telemetry — swallow so a harness hiccup can't break a debate turn.
    // Logged only under MUONROI_DEBUG_HARNESS (No-Silent-Catch) to keep TUI output clean.
    if (process.env.MUONROI_DEBUG_HARNESS === "1") {
      console.error(`[council] council-turn-length emit failed: ${(err as Error)?.message ?? String(err)}`);
    }
  }
}

/**
 * Lock-phrase detector. Counts what fraction of pair-turns in the latest round
 * contain explicit convergence signals. When ≥80% of pair-turns signal "lock",
 * we force shouldContinue=false regardless of leader judgment — sessions like
 * ea13da132dec showed leader continuing past 3 rounds of "Everything Locked"
 * statements because per-round leader-eval slice doesn't weight phrase
 * frequency the same way a code-side count does.
 *
 * Phrases are intentionally broad and language-aware — debate prompt forces
 * English but synthesis might leak some Vietnamese in cross-language sessions.
 */
const LOCK_PHRASES = [
  // English — original phrases (kept for backward compatibility)
  /\bever[yi]thing\s+(is\s+)?locked\b/i,
  /\bfully\s+aligned\b/i,
  /\bcomplete\s+agreement\b/i,
  /\bno\s+remaining\s+(disputes|disagreements|concerns)\b/i,
  /\bdesign\s+(is\s+)?locked\b/i,
  /\barchitectural\s+decisions\s+(are\s+)?locked\b/i,
  /\bagree\s+on\s+where\s+we['']?ve\s+landed\b/i,
  /\bready\s+to\s+(proceed|move|start)\s+to\s+implementation\b/i,
  /\blet['']?s\s+proceed\s+to\s+implementation\b/i,
  /\bfinal\s+(position|confirmation)\b/i,
  // English — broader convergence vocabulary (council-mode upgrade A)
  /\b(i\s+)?(fully\s+|completely\s+)?(agree|agreed|concur)\s+(with|on)\b/i,
  /\bsigned?\s+off\b/i,
  /\bship\s+it\b/i,
  /\bno\s+(further\s+|more\s+)?(objections?|concerns?|issues?)\b/i,
  /\bgreen[\s-]?light\b/i,
  /\blooks?\s+good\s+to\s+(me|go)\b/i,
  /\bgood\s+to\s+(go|ship|proceed)\b/i,
  // Vietnamese — cross-language session safety.
  // NOTE: JS regex `\b` is ASCII-only; accented chars like "í", "ý", "ậ" are
  // treated as non-word, so a trailing `\b` after them never matches. Use
  // `(?=\s|[.,!?;:]|$)` as an explicit word-end guard instead.
  /(^|\s)nh[ấâ]t\s+tr[íi](?=\s|[.,!?;:]|$)/i,
  /(^|\s)[đd][ồô]ng\s+[ýy]\s+(ho[àa]n\s+to[àa]n|v[ớơ]i)(?=\s|[.,!?;:]|$)/i,
  /(^|\s)kh[ôo]ng\s+c[òo]n\s+(g[òo]p\s+[ýy]|[ýy]\s+ki[ếê]n|tranh\s+lu[ậâ]n)(?=\s|[.,!?;:]|$)/i,
  /(^|\s)s[ẵã]n\s+s[àa]ng\s+(tri[ểê]n\s+khai|implement)(?=\s|[.,!?;:]|$)/i,
  /(^|\s)ch[ốô]t\s+(s[ổô]|l[ạa]i|design)(?=\s|[.,!?;:]|$)/i,
];

// Negation guard — if a lock-phrase candidate appears inside a negation
// envelope, treat as NOT locked. Common patterns: "we don't agree",
// "not fully aligned", "tôi không nhất trí". Negation must be within 24 chars
// upstream of the match (heuristic: typical clause length).
const NEGATION_HEAD =
  /\b(don'?t|do\s+not|does\s+not|doesn'?t|cannot|can'?t|not|no(t)?\s+yet|haven'?t|hasn'?t|kh[ôo]ng|ch[ưu]a)\b/i;

function looksLocked(text: string): boolean {
  if (!text || text.length < 20) return false;
  for (const re of LOCK_PHRASES) {
    const match = re.exec(text);
    if (!match) continue;
    // Negation guard: scan a small window upstream for a negation head.
    const windowStart = Math.max(0, match.index - 24);
    const upstream = text.slice(windowStart, match.index);
    if (NEGATION_HEAD.test(upstream)) continue;
    return true;
  }
  return false;
}

export function convergenceRatio(turns: string[]): number {
  const usable = turns.filter((t) => t && t.trim().length >= 20);
  if (usable.length === 0) return 0;
  const locked = usable.filter(looksLocked).length;
  return locked / usable.length;
}

/** True when a participant turn produced no usable content (provider error
 * or empty completion). Used by the circuit breaker. */
export function isFailedTurn(text: string): boolean {
  if (!text) return true;
  const t = text.trim();
  if (t.length === 0) return true;
  return /^\[debate failed:/i.test(t);
}
