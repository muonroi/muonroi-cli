/** Select language constraints for council prompts. */

// ── Debate prompts ───────────────────────────────────────────────────────────

/**
 * Hard-language rule injected into every internal debate/evaluation/summary
 * prompt. The debate itself is engineering-internal and must stay in English
 * so quoted positions, [REFUTED]/[CONFIRMED] tags, JSON evaluations, and
 * cross-turn citations are stable and machine-readable. The user-facing
 * synthesis is what gets translated back into the user's native language.
 */
const ENGLISH_ONLY_RULE =
  `\n## Language Rule (mandatory)\n` +
  `Write your ENTIRE response in English. Do not translate to the user's language ` +
  `even if the topic, the brief, or your partner's message is in another language. ` +
  `Code identifiers, tool output, JSON keys, and citation tags must remain in English. ` +
  `The user-facing summary at the end of the council is the only place where ` +
  `the user's native language is used; the debate is engineering-internal.\n`;

/**
 * Feature B — the debate language rule, parameterized. The user's chosen
 * language IS the debate language (no separate translate-back pass), so the
 * prompts that used to hard-force English now select their rule from the
 * resolved `councilLanguage` setting.
 *
 * Regardless of language, machine-readable tokens stay verbatim English so the
 * original stability guarantee (citation tags, JSON, cross-turn citations) is
 * preserved: `[CONFIRMED via …]` / `[REFUTED via …]` / `[UNVERIFIED: …]` tags,
 * JSON keys and the `type` field, code identifiers, tool output, and STACK LOCK
 * technology names.
 *
 * Modes (`lang` is already normalized by `normalizeCouncilLanguage`):
 *   - undefined / "english" → the historical English-only rule, byte-identical
 *     so existing prompt-string tests and machine-stability are unaffected.
 *   - "auto" → write in the SAME language as the user's brief/topic (detected
 *     from the brief that every debate prompt already embeds).
 *   - any other value → write in that named language.
 */
/**
 * Defect (c), run mttwpmu8ee5b: rounds 0-1 were Vietnamese for all four speakers
 * and in round 2 one speaker answered in English. Round 2+ (`buildFollowupPrompt`)
 * is the first turn whose message body is machine-made text — a running summary
 * and a leader directive — rather than the user's own words, so "match the brief"
 * had nothing left to match. The brief is restored in that prompt AND the rule is
 * made explicit here: the debate language is fixed for the whole debate, never
 * re-derived from whatever text happens to be in this turn.
 */
const NO_LANGUAGE_SWITCH_RULE =
  `Never switch language between rounds: the debate has ONE language for its ` +
  `whole run, and your own earlier turns are in it. A running summary, a leader ` +
  `directive, or a partner turn that arrives in another language does NOT change ` +
  `it — answer in the debate language regardless.\n`;

const NON_ENGLISH_TOKENS_RULE =
  `Keep these verbatim in English no matter what: code identifiers, tool output, ` +
  `JSON keys and the \`type\` field, citation tags (\`[CONFIRMED via …]\`, ` +
  `\`[REFUTED via …]\`, \`[UNVERIFIED: …]\`), and any STACK LOCK technology names. ` +
  `Only your prose/analysis text switches language.\n`;

export function buildLanguageRule(lang?: string): string {
  if (!lang || lang === "english") return ENGLISH_ONLY_RULE;
  if (lang === "auto") {
    return (
      `\n## Language Rule (mandatory)\n` +
      `Write your ENTIRE response in the SAME language the user used in their ` +
      `problem statement for this debate — it is quoted in the "Problem:" line of ` +
      `this prompt. If it is Vietnamese, write in Vietnamese; if Japanese, ` +
      `Japanese; if English, English. ` +
      NO_LANGUAGE_SWITCH_RULE +
      NON_ENGLISH_TOKENS_RULE
    );
  }
  return (
    `\n## Language Rule (mandatory)\n` +
    `Write your ENTIRE response in ${lang}. Do not switch to English for the ` +
    `prose even if the brief or your partner's message is in another language. ` +
    NO_LANGUAGE_SWITCH_RULE +
    NON_ENGLISH_TOKENS_RULE
  );
}

/**
 * Feature B — synthesis-specific language rule. The synthesis prompt already
 * localizes its user-facing output to the user's language; this only adjusts (a)
 * the now-possibly-inaccurate "debate above is entirely in English" preamble and
 * (b) the language-selection instruction when the user PINNED a specific locale.
 *
 * undefined / "english" → the historical block, byte-identical (debate was
 *   English-only, output detected from the Problem Statement).
 * "auto" → same "detect from the Problem Statement" output behavior, but the
 *   preamble no longer falsely claims the debate ran in English.
 * pinned locale → force all prose into that language instead of detecting it.
 */
export function buildSynthesisLanguageRule(lang?: string, callerOwnsFormat = false): string {
  const pinned = lang && lang !== "english" && lang !== "auto" ? lang : undefined;
  if (callerOwnsFormat) {
    // R35 — a contract council's language is resolved up front
    // (contract-language.ts), so an explicit "english" is a fixed language
    // too, not "detect it". Only "auto"/undefined still detects.
    const fixed = lang === "english" ? "English" : pinned;
    return (
      `## Language Rule\nUse ${fixed ?? "the user's language from the Problem Statement"} for free-text prose. ` +
      `Preserve the caller's literal keys, enum values, code and citation tags. ` +
      `The caller's output contract controls the entire answer format.\n\n`
    );
  }
  const debatePreamble =
    !lang || lang === "english"
      ? `The debate above is entirely in English (debate language is forced). `
      : `The debate above was conducted in the same language as the Problem Statement. `;
  const selectLine = pinned
    ? `- Write ALL prose (JSON free-text values AND Part-2 markdown body) in ${pinned}. ` +
      `Do not translate code, identifiers, or quoted citation tags ` +
      `(\`[REFUTED via ...]\`, \`[CONFIRMED via ...]\`).\n\n`
    : `- Detect the user's language from the Problem Statement. If it's Vietnamese, write in ` +
      `Vietnamese. If Japanese, Japanese. If English, English. Do not translate code, identifiers, ` +
      `or quoted citation tags (\`[REFUTED via ...]\`, \`[CONFIRMED via ...]\`).\n\n`;
  return (
    `## Language Rule (mandatory)\n` +
    `${debatePreamble}The user wrote the ` +
    `Problem Statement above in their own native language. You must:\n` +
    `- **Part 1 (JSON)**: keys, the \`type\` field, and citation/tag strings stay in ENGLISH. ` +
    `Free-text values inside JSON fields (\`summary\`, list items, prose sections) MUST use ` +
    `the SAME language the user used in the Problem Statement.\n` +
    `- **Part 2 (Markdown)**: write entirely in the user's native language. Markdown headings ` +
    `that we control (the ones listed below) stay in English as printed, but body text under ` +
    `each heading is in the user's language.\n` +
    selectLine
  );
}
