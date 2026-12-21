import {
  buildCouncilSharedParts,
  contextBeyondBrief,
  joinCouncilSystem,
  ongoingContextInstruction,
} from "./council-brief.js";
import { buildStackLockSection } from "./decisions-lock.js";
import { buildLanguageRule } from "./prompt-language.js";
import { buildResearchSourcePreference } from "./research-mode.js";
import { renderVerifiedEvidenceBlock } from "./synthesis-prompts.js";
import type { ClarifiedSpec, DebateStance, OutputShape } from "./types.js";

export {
  buildClarificationPrompt,
  buildReadinessJudgePrompt,
  buildSpecSynthesisPrompt,
} from "./clarification-prompts.js";
export { buildLanguageRule, buildSynthesisLanguageRule } from "./prompt-language.js";
export { buildSynthesisPrompt, renderVerifiedEvidenceBlock } from "./synthesis-prompts.js";

/**
 * Evidence rule injected into stance prompts. Verification tools may be
 * absent (fast-tier participants skip them) — the rule covers both cases.
 *
 * Strict 1-call cap: debate runs under stepCountIs(2), so the model has at
 * most ONE tool call before it must produce final text. This prompt language
 * is critical — without "at most one" the reasoning models chain tool calls
 * and burn the step budget without producing analytical content (the bug
 * that caused session a7a5690d2049 to fail with 4/4 empty turns).
 */
// Opening turns run tool-free (openingWithRetry → llm.generate, no verification
// tools wired). The rule must NOT advertise tools the model cannot call, or it
// hallucinates `[CONFIRMED via grep:...]` tags for searches it never ran.
const EVIDENCE_RULE_OPENING =
  `\n## Evidence Rule\n` +
  `Stay analytical and ground every claim in the brief + context you were given. ` +
  `You have NO tools in this opening turn — do not claim to have run grep / read_file / web searches.\n` +
  `- For any number or library spec you cannot support from the provided context, mark it \`[UNVERIFIED: <claim>]\` instead of asserting it.\n` +
  `- A later round can verify disputed claims; your job now is a clear, honest analysis.\n`;
const EVIDENCE_RULE_RESPONSE =
  `\n## Evidence Rule\n` +
  `Stay analytical. You may optionally call AT MOST ONE verification tool ` +
  `(grep / read_file / web_fetch / context7) ONLY to verify a SPECIFIC ` +
  `numerical or factual claim that your partner made (or one you'd otherwise invent).\n` +
  `- Do NOT call tools for exploration. Do NOT chain calls — one shot, then full text.\n` +
  `- If no claim needs verification, skip tool use entirely.\n` +
  `Tag verified results: \`[CONFIRMED via <tool>:<evidence>]\` or \`[REFUTED via <tool>:<evidence>]\`.\n` +
  `Uncited numbers you cannot verify: \`[UNVERIFIED: <claim>]\`.\n`;
const EVIDENCE_RULE_FOLLOWUP =
  `\n## Evidence Rule\n` +
  `Stay analytical. You may optionally call AT MOST ONE verification tool ` +
  `(grep / read_file / web_fetch / context7) ONLY when a SPECIFIC factual claim ` +
  `is in dispute and you need evidence to settle it.\n` +
  `- Do NOT call tools for exploration. Do NOT chain calls — one shot, then full text.\n` +
  `- Most follow-up turns will not need any tool call.\n` +
  `Tag verified results: \`[CONFIRMED via <tool>:<evidence>]\` or \`[REFUTED via <tool>:<evidence>]\`.\n` +
  `Uncited numbers you cannot verify: \`[UNVERIFIED: <claim>]\`.\n`;

/**
 * Scope discipline (F10). Debate turns are for DIRECTION — a stance, its
 * reasoning, and a cross-question — not for delivering the work product. Left
 * unconstrained, models "over-deliver": a researcher opening once emitted a full
 * `docs/plans/…-implementation-plan.md` with file contents and a
 * "REQUIRED SUB-SKILL: executing-plans / Which approach?" handoff — the
 * synthesis stage's job, not a debate turn's. This keeps turns argumentative and
 * leaves the plan/spec/code to the Leader's synthesis.
 */
const DEBATE_SCOPE_RULE =
  `\n## Scope\n` +
  `This is a debate about DIRECTION, not an implementation handoff. In your turn do NOT:\n` +
  `- write out file contents, code files, or a full step-by-step implementation/execution plan;\n` +
  `- emit task lists, "Final file content:", plan-file templates, or "next steps / which approach?" handoffs.\n` +
  `Argue your position and its trade-offs; the Leader's synthesis owns the plan and any artifacts.\n`;

/**
 * Length discipline injected into every debate turn (F13 token-thrift). The
 * debate-turn ceilings are generous (4096-6144 maxTokens) and reasoning models
 * left unbounded emit ~400-600 words/turn — ~17 turns/debate is token-heavy and
 * directly fights the "tiết kiệm token" goal. A concrete word cap + "density
 * over length" cuts filler / preamble / brief-restating while keeping the
 * analytical core (position, reasoning bullets, the cross-question). This does
 * NOT lower maxTokens: reasoning models need that headroom to think without
 * empty-turn truncation (see llm.ts) — the saving comes from the model writing
 * less, not from a hard output ceiling. The text deliberately contains none of
 * the prompt substrings the council mocks route on (e.g. "responding to",
 * "continuing a discussion", "team lead", "Summarize this discussion").
 */
function concisenessRule(maxWords: number): string {
  return (
    `\n## Length (be token-thrifty)\n` +
    `Keep this turn under ~${maxWords} words. Open with your position in one line, ` +
    `then 2-4 bullets of your strongest reasoning. No preamble, no restating the ` +
    `brief, no filler — density over length. A tight argument beats a long one.\n`
  );
}

/** Resolve the persona label used inside debate prompts. Stance wins; role is fallback. */
function personaOf(role: string, stance?: DebateStance): { label: string; lens: string; focus: string } {
  if (stance) {
    return {
      label: stance.name,
      lens: stance.lens,
      focus: stance.focus ?? "",
    };
  }
  return {
    label: `${role} specialist`,
    lens: `the ${role} discipline — what a proposal costs, breaks, or unlocks in your domain, judged with a practitioner's scar tissue`,
    focus: "",
  };
}

export function buildOpeningPrompt(ctx: {
  speakerRole: string;
  partnerRole: string;
  speakerStance?: DebateStance;
  partnerStance?: DebateStance;
  spec: ClarifiedSpec;
  outputShape?: OutputShape;
  conversationContext?: string;
  /** Feature B — resolved council debate language (undefined → English). */
  language?: string;
}): { system: string; prompt: string } {
  const me = personaOf(ctx.speakerRole, ctx.speakerStance);
  const them = personaOf(ctx.partnerRole, ctx.partnerStance);
  const guardrails = ctx.outputShape?.guardrails?.length
    ? `\nGuardrails for this discussion:\n${ctx.outputShape.guardrails.map((g) => `- ${g}`).join("\n")}\n`
    : "";
  const focusLine = me.focus ? `\nYour specific focus: ${me.focus}\n` : "";
  const stackLock = buildStackLockSection(ctx.spec);
  // R1 fix round 1 (M2): the block already carries the parent context, which
  // `conversationContext` starts with; send only what the block does not.
  const conversationContext = ctx.conversationContext
    ? contextBeyondBrief(ctx.spec, ctx.conversationContext)
    : ctx.conversationContext;
  return {
    // R1 — two system messages (council-brief.ts): the shared block (the brief
    // that used to sit before "Deliver your opening analysis"), then this
    // opening's instructions.
    system: joinCouncilSystem(
      ...buildCouncilSharedParts(ctx.spec),
      `You are the "${me.label}", and you own that chair. Your lens: ${me.lens}. ` +
        `Speak like someone who has watched this exact class of problem fail before — not like a document.\n` +
        `You are entering a discussion with the "${them.label}" (${them.lens}). ` +
        `They are sharp and they will push back; a claim you cannot defend is a claim you should not open with.\n` +
        focusLine +
        buildLanguageRule(ctx.language) +
        EVIDENCE_RULE_OPENING +
        DEBATE_SCOPE_RULE +
        concisenessRule(220) +
        (stackLock ? `\n${stackLock}\n` : "") +
        guardrails +
        (conversationContext ? `\n## Conversation Context\n${conversationContext}\n\n---\n\n` : "\n") +
        `Deliver your opening analysis in your own voice. Take the success criteria one by one: say plainly ` +
        `which are easy, which are hard, and where — from your seat — the bodies are buried. ` +
        `Close by putting one pointed question to the "${them.label}": the question you most need answered before you would sign off.`,
    ),
    prompt: `Open the debate from your stated lens. Stake out a real position — a stance nobody could disagree with is not a stance. Be specific and evidence-based, and do not drift into another role's perspective; your value here is depth, not coverage.`,
  };
}

export function buildResponsePrompt(ctx: {
  speakerRole: string;
  partnerRole: string;
  speakerStance?: DebateStance;
  partnerStance?: DebateStance;
  speakerPosition: string;
  partnerPosition: string;
  spec: ClarifiedSpec;
  /** Feature B — resolved council debate language (undefined → English). */
  language?: string;
  /**
   * C2 — this round's item-scoped focus text (see `CouncilConfig.perRoundFocus`
   * / `buildItemDebateTopic`), when the debate was scoped to argue one item
   * per round. Lives in the `prompt` tail, never `system` — round 1 only
   * calls this builder once per pair, so there is no cache-prefix concern,
   * but keeping the placement consistent with `buildFollowupPrompt` means a
   * caller never has to remember which builder is cache-sensitive. Omitted →
   * `prompt` is byte-identical to today (the shared topic in `system` above
   * is unaffected either way).
   */
  focus?: string;
}): { system: string; prompt: string } {
  const me = personaOf(ctx.speakerRole, ctx.speakerStance);
  const them = personaOf(ctx.partnerRole, ctx.partnerStance);
  const stackLock = buildStackLockSection(ctx.spec);
  return {
    // R1 — two system messages: the shared block (the Discussion Brief + ongoing
    // context data that sat after the stack lock), then this turn's
    // instructions, which keep the ongoing-context instruction where it was.
    system: joinCouncilSystem(
      ...buildCouncilSharedParts(ctx.spec),
      `You are the "${me.label}" (lens: ${me.lens}) responding to the "${them.label}" (lens: ${them.lens}). ` +
        `This is a working session between peers — candid, specific, zero diplomacy theater.\n` +
        buildLanguageRule(ctx.language) +
        EVIDENCE_RULE_RESPONSE +
        DEBATE_SCOPE_RULE +
        concisenessRule(160) +
        (stackLock ? `\n${stackLock}\n` : "") +
        `\n` +
        ongoingContextInstruction(ctx.spec) +
        `React the way a good colleague does:\n` +
        `- Where they are right, concede fast — one line — then build their point somewhere they did not take it\n` +
        `- Where they are wrong, say so plainly and name the exact assumption that breaks\n` +
        `- Name the blind spot: the thing your lens sees that theirs structurally cannot\n\n` +
        `End by pressing them with one sharp question — aimed at the weakest joint in their argument.\n\n` +
        `Do NOT include round numbers (e.g. "Round N", "Round 2 Response", "Reply #3") ` +
        `or any numeric counter referring to the discussion round in your output. ` +
        `The orchestrator already prints round headers above your response.`,
    ),
    prompt:
      (ctx.focus ? `## This round's item focus\n${ctx.focus}\n\n` : "") +
      `Their analysis (${them.label}):\n${ctx.partnerPosition}\n\n` +
      `Your own analysis for context:\n${ctx.speakerPosition}`,
  };
}

export function buildFollowupPrompt(ctx: {
  speakerRole: string;
  partnerRole: string;
  speakerStance?: DebateStance;
  partnerStance?: DebateStance;
  partnerPosition: string;
  /** Speaker's own most recent stance (single message, not full history). */
  speakerLastPosition?: string;
  round: number;
  runningSummary?: string;
  spec: ClarifiedSpec;
  /** Feature B — resolved council debate language (undefined → English). */
  language?: string;
  /**
   * S5 — the human's steering for THIS round, already formatted. Lives in the
   * prompt TAIL, never in `system`: the system string is byte-identical from
   * round 2..N for a given speaker and that is what makes the provider prompt
   * cache hit. Putting a per-round instruction there would bust the prefix on
   * exactly the rounds a user is most likely to steer.
   */
  steering?: string;
  /**
   * The LEADER's directive for this round — its focus plus the criteria still
   * unmet, from `buildLeaderDirective`.
   *
   * Until this existed the leader graded every round with a real model call
   * (`evaluateDebate`) and the verdict went only to the UI and the round record:
   * the speakers never learned which criteria were still open or what the leader
   * wanted next, so every round restarted from the same spec. That is why a live
   * run could sit at 0/3 criteria after several rounds — nothing steered the
   * debate toward the gap.
   *
   * Tail, not `system`, for the same reason as `steering`: it changes every round
   * and would otherwise bust the cacheable prefix. Kept as its own field rather
   * than folded into `steering` so a speaker can tell a human's instruction apart
   * from the leader's.
   */
  leaderDirective?: string;
  /**
   * C2 — this round's item-scoped focus text (see `CouncilConfig.perRoundFocus`
   * / `buildItemDebateTopic`), when the debate was scoped to argue one item
   * per round. Tail-only, same reason as `steering`/`leaderDirective`: it
   * changes every round and would otherwise bust the cacheable `system`
   * prefix. Omitted → `prompt` is byte-identical to today.
   */
  focus?: string;
}): { system: string; prompt: string } {
  const me = personaOf(ctx.speakerRole, ctx.speakerStance);
  const them = personaOf(ctx.partnerRole, ctx.partnerStance);
  const stackLock = buildStackLockSection(ctx.spec);
  return {
    // Cache-prefix stability (see project_cache_prefix_stability): every clause
    // here depends ONLY on (speaker, partner, stance, spec, language) — all
    // stable across rounds — so this `system` string is byte-identical from
    // round 2..N for the same speaker. The per-round-dynamic bits (round number,
    // running summary) MUST live in the `prompt` tail below, never here: a
    // provider prompt-cache keys on the exact prefix, and the round number used
    // to sit in the FIRST sentence, busting the cached prefix every round.
    //
    // R1 — the shared block comes first. It is the user's OWN words: rounds 0-1
    // carry the brief too, and round 2+ once did not, which is what let the
    // "auto" language rule come loose (defect (c)) — it pointed at a brief that
    // was not in the prompt. Derived only from `spec`, so it is byte-identical
    // across every call this model makes in the council, not just round 2..N.
    // Fix round 1: the block is its own (first) system message.
    system: joinCouncilSystem(
      ...buildCouncilSharedParts(ctx.spec),
      `You are the "${me.label}" (lens: ${me.lens}) continuing a discussion with the "${them.label}" (lens: ${them.lens}). ` +
        `The easy points are settled; what remains is the hard residue — spend your words only there.\n` +
        buildLanguageRule(ctx.language) +
        EVIDENCE_RULE_FOLLOWUP +
        concisenessRule(140) +
        (stackLock ? `\n${stackLock}\n` : "") +
        `\n` +
        ongoingContextInstruction(ctx.spec) +
        `## Success Criteria (what we need to resolve)\n` +
        ctx.spec.successCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n") +
        `\n\n` +
        `Read their latest response like a peer, not a debater scoring points. Then:\n` +
        `- If they landed a real hit, say so and update — changing your mind on evidence is strength, not defeat\n` +
        `- If you still disagree, do not repeat yourself louder; bring NEW evidence or attack from an angle you have not used\n` +
        `- If you have genuinely converged, declare it in one sentence and stop arguing\n\n` +
        `Stay in your lane — your lens, not theirs. ` +
        `Be concise. End with: do you agree on where we've landed?\n\n` +
        `When a "Discussion State So Far" summary is present in the message below, ` +
        `focus on UNRESOLVED points only — restating agreed positions is dead weight.\n\n` +
        `Do NOT include round numbers (e.g. "Round N", "Response Round 2", "Round 4") ` +
        `or any numeric counter referring to the discussion round in your output. ` +
        `The orchestrator already prints round headers above your response.`,
    ),
    // Per-round dynamic content lives here so the `system` prefix above stays
    // cacheable. The first user message already changes every round (partner's
    // latest response differs), so nothing cacheable is lost by placing the
    // round number / running summary here.
    prompt:
      // Steering leads: it is the one instruction in this message that came from
      // a human watching the run, and it must not be read as part of the
      // partner's argument.
      (ctx.steering ? `${ctx.steering}\n\n` : "") +
      (ctx.leaderDirective ? `## Leader directive for this round\n${ctx.leaderDirective}\n\n` : "") +
      (ctx.focus ? `## This round's item focus\n${ctx.focus}\n\n` : "") +
      (ctx.runningSummary ? `## Discussion State So Far\n${ctx.runningSummary}\n\n` : "") +
      (ctx.speakerLastPosition ? `Your previous position:\n${ctx.speakerLastPosition}\n\n` : "") +
      `Their latest (${them.label}):\n${ctx.partnerPosition}`,
  };
}

// ── Leader evaluation prompt (replaces convergence-check) ────────────────────

/**
 * One criterion's verdict as the leader itself decided it in the PREVIOUS round,
 * projected onto the pinned spec criteria (index-aligned by the caller).
 *
 * The leader re-graded every criterion from scratch each round with no memory of
 * what it had already concluded, which is how a criterion marked MET in round 2
 * could silently regress to unmet in round 3 once the supporting exchange
 * scrolled out of the evidence window.
 */
export interface LeaderPriorVerdict {
  criterion: string;
  met: boolean;
  /** Closable only after the debate (code landed, tests run) — not a debate failure. */
  deferred: boolean;
  /** The reason/evidence the leader gave for that verdict; "" when unrecorded. */
  evidence: string;
}

/**
 * Render the leader's own previous verdict for the prompt TAIL.
 *
 * Exported for the caller to reuse and for direct testing; the builder below
 * calls it, so it reaches the shipped path either way. Returns "" when there is
 * nothing to show (round 1, or no pinned criteria) so the caller can concatenate
 * unconditionally.
 */
export function renderPriorVerdictBlock(round: number, verdicts: readonly LeaderPriorVerdict[]): string {
  if (verdicts.length === 0 || round <= 1) return "";
  const lines = verdicts.map((v, i) => {
    const mark = v.deferred ? "DEFERRED (closable only after the debate)" : v.met ? "MET" : "OPEN";
    const why = v.evidence.trim() ? v.evidence.trim() : "(no reason recorded)";
    return `${i + 1}. [${mark}] ${v.criterion}\n   you said: ${why}`;
  });
  return `## Your verdict last round (Round ${round - 1})\n${lines.join("\n")}\n\n`;
}

export function buildLeaderEvaluationPrompt(ctx: {
  spec: ClarifiedSpec;
  exchangeLogs: string;
  round: number;
  /**
   * B1 — the leader's OWN verdict from the previous round, per criterion, with
   * the reason it gave. Rendered in the prompt tail (never in `system`) so the
   * cacheable prefix stays byte-stable across rounds. Omit on round 1.
   */
  priorVerdicts?: readonly LeaderPriorVerdict[];
  /** Feature B — resolved council debate language (undefined → English). */
  language?: string;
  /**
   * Panel role labels active this round. When present, the eval schema gains a
   * per-criterion `stances` map so the leader records WHERE EACH PANELIST STANDS
   * as part of the grading it already does — the stance matrix (Ctrl+T) and the
   * rail's inline split sigils cost no extra model call. Omit to keep the
   * legacy schema exactly as it was.
   */
  participants?: readonly string[];
  /**
   * C2 — this round's item-scoped focus text (see `CouncilConfig.perRoundFocus`
   * / `buildItemDebateTopic`), when the debate was scoped to argue one item
   * per round. Tail-only, same cache-prefix-stability reason as
   * `priorVerdicts`/`exchangeLogs` below. Omitted → `prompt` is byte-identical
   * to today.
   */
  focus?: string;
  /**
   * S1c — validated grounding-verify rows (see renderVerifiedEvidenceBlock).
   * Tail-only, like `focus`/`priorVerdicts`. Omitted/empty → `prompt` is
   * byte-identical to the pre-S1c prompt.
   */
  verifiedEvidence?: string;
}): {
  system: string;
  prompt: string;
} {
  const stackLock = buildStackLockSection(ctx.spec);
  // Per-criterion stance capture. Only emitted when the caller supplied the
  // roster — without the exact role labels the leader would invent column names
  // and every stance would be dropped by the normalizer anyway.
  const roster = (ctx.participants ?? []).map((r) => r.trim()).filter((r) => r.length > 0);
  const stanceSchemaField =
    roster.length > 0 ? `, "stances": {${roster.map((r) => `"${r}": "+|-|~|null"`).join(", ")}}, "split": "..."` : "";
  const stanceRule =
    roster.length > 0
      ? `\n## Per-criterion stances (IMPORTANT)\n` +
        `For every criterion, record where EACH panelist stands, using exactly these role keys: ${roster.join(", ")}.\n` +
        `  "+"   the panelist argued FOR this criterion being satisfied\n` +
        `  "-"   the panelist argued AGAINST it / raised an unresolved objection to it\n` +
        `  "~"   the panelist accepted it only under a stated condition\n` +
        `  null  the panelist has NOT spoken to this criterion in the debate so far\n` +
        `Use null freely and honestly. Do NOT infer agreement from silence — a panelist who never ` +
        `addressed a criterion is null, never "+". Reporting a stance nobody took is the single worst ` +
        `failure here: the user reads this table to decide whether to keep paying for rounds.\n` +
        `Set "split" to one short sentence naming the actual disagreement ONLY when panelists conflict ` +
        `on that criterion; use an empty string otherwise.\n\n`
      : "";
  const outOfStackCheck = stackLock
    ? `\n## Out-of-stack enforcement\n` +
      `Scan the final positions for proposals that cite frameworks or technologies NOT in the STACK LOCK above.\n` +
      `If any participant's final position cites an out-of-stack technology (e.g. Next.js, shadcn, NestJS), ` +
      `set "outOfStackViolations" to the list of offending tech names and set "consensusQuality" to "partial". ` +
      `When all positions stay within the locked stack, set "consensusQuality" to "full".\n\n`
    : "";
  return {
    // R1 — two system messages: the shared block (it carries the ongoing context
    // data that sat after the criteria), then the moderator instructions, which
    // keep the ongoing-context instruction where it was.
    system: joinCouncilSystem(
      ...buildCouncilSharedParts(ctx.spec),
      `You are the discussion moderator evaluating whether a multi-expert debate has produced sufficient results.\n` +
        buildLanguageRule(ctx.language) +
        (stackLock ? `\n${stackLock}\n` : "") +
        `\n## Success Criteria to Evaluate\n` +
        ctx.spec.successCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n") +
        `\n\n` +
        ongoingContextInstruction(ctx.spec) +
        `For EACH criterion, determine:\n` +
        `- Is it adequately addressed by the debate? (met/not-met)\n` +
        `- What evidence from the debate supports this?\n\n` +
        `If the debate is stuck because participants lack factual information (not opinions), set needsResearch=true and provide the research query.\n\n` +
        `## Early-exit bias (IMPORTANT)\n` +
        `Set shouldContinue=false aggressively when ANY of these convergence signals appear in the latest exchanges:\n` +
        `- Multiple participants use phrases like "final position", "where we've landed", "agreed approach", "I concede", "you're right", "I've updated my view"\n` +
        `- The remaining disagreements are minor wording, not substantive trade-offs\n` +
        `- The next round would mostly repeat already-stated positions\n` +
        `Continuing past convergence wastes ~120-150s per round and adds no new content. Prefer to stop early — the user can always /ask-followup to clarify a specific point.\n\n` +
        // B1 — continuity rule. STATIC on purpose: it is emitted every round with
        // identical bytes (including round 1, where it is inert) so the `system`
        // prefix stays cacheable. The per-round DATA it refers to lives in the
        // prompt tail, per the same discipline buildFollowupPrompt documents.
        `## Continuity with your own prior verdict (IMPORTANT)\n` +
        `When a "Your verdict last round" block appears in the message below, it lists what YOU already decided ` +
        `for each criterion and the reason you gave. It is your record, not a suggestion from anyone else.\n` +
        `- Start from it. Do not re-derive every criterion from scratch — the debate is cumulative, and evidence ` +
        `that satisfied a criterion in an earlier round does not stop counting because it is no longer in the ` +
        `most recent exchanges below.\n` +
        `- A criterion you previously marked MET may be marked not-met again ONLY if you state, in that ` +
        `criterion's "evidence", what specifically un-did it (an objection raised since, a fact that turned out ` +
        `wrong, a scope change). Name it.\n` +
        `- Silently flipping MET back to not-met with no such statement is a grading error, not a valid outcome: ` +
        `it makes the run look like it is losing ground when nothing changed.\n` +
        `- A criterion previously marked DEFERRED stays deferred unless the debate has since made it settleable ` +
        `by argument.\n\n` +
        stanceRule +
        outOfStackCheck +
        `Output ONLY a JSON object (no markdown):\n` +
        `{\n` +
        `  "nextRoundFocus": "one short phrase naming the single most important point the NEXT round should resolve (empty string if you are stopping)",\n` +
        `  "allCriteriaMet": true/false,\n` +
        `  "criteriaStatus": [{"criterion": "...", "met": true/false, "deferred": true/false, "evidence": "..."${stanceSchemaField}}],  // EXACTLY one entry per Success Criterion above, IN THE SAME ORDER. Do not merge, split, reorder, or invent criteria — the user pins these and watches each one.\n` +
        `    // "deferred": set TRUE only when the criterion cannot be closed by DEBATING at all — it requires the change to be landed, a command/test to be run, or the changed behaviour to be observed. A deferred criterion is NOT a failure of the debate and NOT something more rounds can fix; the debate's job for it is to specify it precisely enough to be verified later. Set FALSE when the panel could in principle settle it by argument and evidence (a decision, an inventory, a design, a trade-off, an acceptance criterion). Never mark a criterion both met=false and deferred=false unless another round could genuinely move it.\n` +
        `  "unresolvedPoints": ["point 1"],\n` +
        `  "needsResearch": false,\n` +
        `  "researchQuery": null,\n` +
        `  "shouldContinue": true/false,\n` +
        `  "reason": "one sentence explaining your decision",\n` +
        `  "extendRounds": 0  // set to 1-3 ONLY when one critical point is genuinely close to resolving but not yet there; 0 otherwise. The orchestrator applies this only if rounds remain — do not try to track the round count yourself.\n` +
        (stackLock
          ? `  ,\n  "consensusQuality": "full",  // "full" when all positions stay within locked stack; "partial" when out-of-stack violations found\n` +
            `  "outOfStackViolations": []  // list of out-of-stack tech names cited by participants (empty when none)\n`
          : "") +
        `}`,
    ),
    // Per-round dynamic content lives here ONLY — the `system` string above must
    // stay byte-identical from round to round or the provider prompt cache misses
    // on every leader evaluation (the single largest non-panel cost of a run).
    prompt:
      (ctx.focus ? `## This round's item focus\n${ctx.focus}\n\n` : "") +
      renderPriorVerdictBlock(ctx.round, ctx.priorVerdicts ?? []) +
      renderVerifiedEvidenceBlock(ctx.verifiedEvidence) +
      `## Debate (Round ${ctx.round})\n${ctx.exchangeLogs}`,
  };
}

// ── Round summary ────────────────────────────────────────────────────────────

export function buildRoundSummaryPrompt(
  allExchanges: string,
  topic: string,
  round: number,
  /** Feature B — resolved council debate language (undefined → English). */
  language?: string,
  /**
   * R1 — the council's spec. When given (every council call site), the system
   * starts with the shared block (council-brief.ts) and the problem statement —
   * `topic` at the call sites — is read from that block instead of being
   * repeated in the prompt: the summary runs on a member's model (or the
   * leader's cost tier), so it reuses that model's cached brief. Omitted →
   * the pre-R1 output, byte-identical.
   */
  spec?: ClarifiedSpec,
): {
  system: string;
  prompt: string;
} {
  const instructions =
    `Summarize this discussion in 3-5 bullet points.` +
    buildLanguageRule(language) +
    `\nYou are the debate's working memory — later turns see ONLY your bullets, so anything you drop is lost. Capture:\n` +
    `1. AGREED — points both sides now share\n` +
    `2. DISPUTED — live disagreements, with each side's strongest single argument (not their weakest)\n` +
    `3. NEW — evidence, verified facts, or angles that first surfaced this round\n` +
    `Be concise — one line per bullet. No preamble, no color commentary. ` +
    `Do NOT write "Round N" or any round-number counter in your bullets — this summary is fed into later turns, where round labels read as robotic noise. Refer to points by their content.`;
  if (spec) {
    return {
      system: joinCouncilSystem(...buildCouncilSharedParts(spec), instructions),
      prompt: `Round ${round} discussion on: the problem in the Discussion Brief above\n\n${allExchanges}`,
    };
  }
  return {
    system: instructions,
    prompt: `Round ${round} discussion on: ${topic}\n\n${allExchanges}`,
  };
}

// ── Synthesis + Planning ─────────────────────────────────────────────────────

/** Build the leader-LLM prompt that proposes stances + output shape for a topic. */
export function buildDebatePlanPrompt(spec: ClarifiedSpec): { system: string; prompt: string } {
  return {
    // R1 — the topic / constraints / criteria / scope / ongoing context that
    // were the user prompt are now the shared block at the head of `system`.
    // That left the prompt with no data, so the output contract (the last
    // paragraph of the old `system`) moved there, unchanged. debate-planner.ts
    // appends its per-council sections (PIL, intent lock, EE, ecosystem) to
    // `system`, after these instructions.
    system: joinCouncilSystem(
      ...buildCouncilSharedParts(spec),
      `You are the lead facilitator for a multi-expert discussion. Before the debate starts, ` +
        `you decide what KIND of conversation this is and what specialists should participate.\n\n` +
        `## Language Rule\n` +
        `All structured fields you produce — stance \`name\`, \`lens\`, \`focus\`, output-shape \`key\`/\`heading\`/\`prompt\`, and \`guardrails\` — MUST be in English. ` +
        `These power English-only debate prompts and citation tags. ` +
        `The only field allowed (and required) to be in the user's language is \`intentSummary\`, which is displayed to the user.\n\n` +
        `Read the topic carefully. Topics vary widely:\n` +
        `- Evaluation/comparison ("compare X vs Y", "review project", "đánh giá") → analyst stances, evaluation output\n` +
        `- Implementation ("build X", "fix bug Y", "add feature Z") → engineering stances, plan output\n` +
        `- Decision ("should we X?", "X or Y?") → advocate/skeptic stances, decision output\n` +
        `- Investigation ("why does X fail?", "what causes Y?") → investigator stances, finding output\n` +
        `- Open-ended exploration → diverse curious stances, exploration output\n` +
        `Do NOT force every topic into the same shape.\n\n` +
        `Propose:\n` +
        `1. \`stances\`: 2-3 specialists tailored to THIS topic. Each has a distinct lens that produces ` +
        `productive disagreement. Avoid overlap. Stances should fit the topic, NOT generic ` +
        `"implement/verify/research" labels.\n` +
        `   **When \`outputShape.kind === "implementation_plan"\`, AT LEAST ONE stance MUST be a Product/User-side voice** — ` +
        `e.g. "Product Owner", "User Advocate", "Customer Proxy", "MVP Skeptic". Its lens MUST challenge scope: ` +
        `"what does the user actually need on day 1?", "what are we over-building?", "would the user pay for this if it shipped tomorrow?". ` +
        `This counter-balances engineering stances (Architect/Cost/Skeptic) that historically inflate scope ` +
        `(e.g. proposing multi-tenant SaaS for a 5-word "todo app" prompt). Engineering-only rosters are REJECTED.\n` +
        `2. \`outputShape\`: the JSON sections the synthesis should produce. ` +
        `Pick keys/headings that match what the user actually wants to receive. ` +
        `Be specific to the topic.\n` +
        `\nUse the following per-kind templates as the starting point — adapt section keys to the specific topic, but keep the shape (list vs objectList) and the structured fields for objectLists. These templates exist because earlier sessions produced loose bullet lists that the user couldn't act on.\n` +
        `\n**evaluation** — comparing or grading existing thing(s):\n` +
        `  - strengths: list — concrete strengths with evidence\n` +
        `  - weaknesses: list — concrete weaknesses with evidence\n` +
        `  - comparisons: objectList of {dimension, subject_a, subject_b, winner, why} — only when comparing multiple subjects\n` +
        `  - recommendation: text — decisive verdict\n` +
        `\n**implementation_plan** — building/changing something:\n` +
        `  - agreed_architecture: text — what the design IS, in prose\n` +
        `  - entities: objectList of {name, fields, relationships} — the domain model. ` +
        `\`fields\` is a CSV of \`name:type[?]\` (e.g. "id:uuid, title:string, completed:bool, createdAt:timestamp"). ` +
        `\`relationships\` lists FK/nav properties (e.g. "userId → User(id)"). REQUIRED for any topic that involves persistence; ` +
        `omit only when the change is pure-refactor with zero schema impact.\n` +
        `  - endpoints: objectList of {method, path, request_body, response_body, auth_required} — the HTTP/RPC surface. ` +
        `Use concrete names (e.g. \`POST /todos\` not "create endpoint"). REQUIRED for any topic that exposes an API.\n` +
        `  - acceptance_criteria: list of Gherkin-style "Given X / When Y / Then Z" assertions OR ` +
        `concrete pass/fail predicates ("User can create a todo and see it in the list within 1s"). ` +
        `These are what the verify step uses to score Done. REQUIRED — at least 3.\n` +
        `  - tradeoffs: objectList of {decision, option_a, option_b, chosen, why}\n` +
        `  - risks: objectList of {description, severity: "High"|"Medium"|"Low", mitigation}\n` +
        `  - actionItems: objectList of {step, owner_lens, time_estimate, depends_on, acceptance_criteria}\n` +
        `  - dissenting_notes: list — minority opinions NOT to lose in synthesis (e.g. "X argued for B over A; if assumption Y fails, revisit")\n` +
        `  - mvp_definition: objectList of {feature, included_in_v1: "yes"|"no", reason} — ` +
        `EVERY major feature must appear here with an explicit v1-include decision and a one-line reason. ` +
        `This forces the council to make scope decisions instead of writing fluff like "lean MVP". ` +
        `Features marked "no" must still appear, with the deferral reason.\n` +
        `  Order actionItems by dependency — predecessors before dependents.\n` +
        `\n**decision** — choose between options:\n` +
        `  - options: objectList of {name, pros, cons, cost_estimate}\n` +
        `  - recommendation: text — which option, decisively\n` +
        `  - rationale: list — reasons supporting the choice\n` +
        `  - kill_criteria: list — conditions under which this decision should be revisited\n` +
        `\n**investigation** — diagnose a bug or understand a failure:\n` +
        `  - hypotheses: objectList of {hypothesis, evidence_for, evidence_against, likelihood: "High"|"Medium"|"Low", next_diagnostic}\n` +
        `  - recommended_diagnostic: text — the ONE next step that maximally discriminates between top hypotheses\n` +
        `  - confidence_level: text — how confident are we that root cause is in this list?\n` +
        `  - kill_signal: text — what evidence would tell us we've found the actual root cause\n` +
        `\n**exploration** — feasibility / greenfield idea:\n` +
        `  - feasibility_matrix: objectList of {approach, blockers, cost_estimate, mvp_scope, confidence}\n` +
        `  - competitive_landscape: list — existing solutions that already do this or part of it\n` +
        `  - kill_criteria: list — conditions under which the idea is NOT worth pursuing\n` +
        `  - recommendation: text — go / no-go / scoped pilot\n` +
        `3. \`guardrails\`: behavioral rules participants must obey. ` +
        `Examples: "cite sources for numbers", "do not propose code changes", "stay within YYYY constraint".\n` +
        `   For \`implementation_plan\` debates, ALWAYS include this scope-drift guardrail verbatim: ` +
        `"If any actionItem, entity, or endpoint requires multi-tenancy, enterprise auth-as-a-service, ` +
        `org/team hierarchy, or other enterprise infrastructure when the user's original prompt is < 25 words ` +
        `AND mentions none of those words explicitly, move it to \`dissenting_notes\` with reason 'scope inflation beyond user prompt'. ` +
        `Default to single-user / personal scope unless the prompt says otherwise." ` +
        `This counters the historical pattern where a 5-word prompt like 'tạo todo app' produced a multi-tenant SaaS plan.\n\n` +
        `4. \`plannedRounds\`: 1-5. How many discussion rounds you expect this topic to need. ` +
        `Simple yes/no decisions: 1-2. Multi-faceted design or trade-off analysis: 3. ` +
        `Deep architecture / multi-system debate: 4-5. The leader can extend this ` +
        `mid-debate if needed — DO NOT pad. Cheaper is faster and uses less context.` +
        // Fix round 1 (M3): the ongoing-context instruction (it closed the old
        // user prompt, after the data) follows the instructions here.
        (ongoingContextInstruction(spec) ? `\n\n${ongoingContextInstruction(spec).trimEnd()}` : ""),
    ),
    prompt:
      `Output ONLY a JSON object (no markdown, no preamble):\n` +
      `{\n` +
      `  "intentSummary": "one sentence in the user's language naming what they want",\n` +
      `  "stances": [{"name": "Comparative Analyst", "lens": "How does X stack up vs Y on dimension Z?", "focus": "specific concrete focus"}],\n` +
      `  "outputShape": {\n` +
      `    "kind": "evaluation|implementation_plan|decision|investigation|exploration|other",\n` +
      `    "sections": [\n` +
      `      {"key": "strengths", "heading": "Strengths", "prompt": "what the subject does well, with evidence", "shape": "list"},\n` +
      `      {"key": "recommendation", "heading": "Recommendation", "prompt": "decisive verdict in 1-2 sentences", "shape": "text"}\n` +
      `    ],\n` +
      `    "guardrails": ["cite the source for any numeric claim", "..."]\n` +
      `  },\n` +
      `  "plannedRounds": 3\n` +
      `}`,
  };
}

// ── Research output template (Phase 14 CQ-05) ────────────────────────────────

/**
 * Builds the system prompt for the research role.
 *
 * When `hasUrl` is true, injects a mandatory instruction to use fetch_url (preferred
 * for content) or a browser tool (playwright/chrome when screenshots or heavy JS interaction
 * are required) before reporting Frontend Findings (CQ-04).
 *
 * Output format enforces 3 labelled sections with citation requirements (CQ-05).
 */
export function buildResearchSystemPrompt(hasUrl: boolean, internetFirst = false): string {
  const urlInstruction = hasUrl
    ? `\n## URL Research Requirement\n` +
      `This topic contains a URL. You MUST use the native fetch_url tool (preferred for most pages) ` +
      `or a browser tool (playwright/chrome-devtools when you need screenshots, rendered layout, or interaction) ` +
      `before reporting Frontend Findings. Do not skip this step.\n`
    : "";

  // Source preference is declared ONCE in research-mode.ts and rendered
  // identically by the isolated explore research path (debate.ts) — the two
  // used to carry independent copies, and only the internet-first copy named
  // any external tool. See research-mode.ts for the measured cost of that.
  const modeBlock = `\n${buildResearchSourcePreference(internetFirst)}`;

  return (
    `You are a research specialist. Gather FACTS using available tools.\n` +
    modeBlock +
    urlInstruction +
    `\n## Output Format (MANDATORY — 3 sections, no exceptions)\n\n` +
    `## Source Code Findings\n` +
    `Each finding must cite [file:line]. Example: \`src/council/index.ts:43\`.\n` +
    (internetFirst
      ? `If the workspace is empty, write: _No source code in workspace — internet-first mode._\n\n`
      : `If nothing found, write: _No relevant source code found._\n\n`) +
    `## Internet Findings\n` +
    `Each finding must cite [url]. Example: \`[https://example.com/page]\`.\n` +
    `If no internet search was performed, write: ` +
    `_No internet research performed (tavily/web-fetch unavailable or not needed)._\n\n` +
    `## Frontend Findings (live)\n` +
    `Each finding must cite [snapshot:uid] from a Playwright/Chrome-DevTools screenshot/inspection **if** a browser tool was used.\n` +
    `For ordinary pages, cite the result of fetch_url. If no URL inspection happened, write: _No live frontend inspection performed._\n\n` +
    `Do NOT speculate. Only report what you verified with tools.`
  );
}
