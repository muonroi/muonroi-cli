/** Turn interview questions into localized user choices. */
import type { CouncilQuestionOption } from "../types/index.js";
import { getCouncilLanguage } from "../utils/settings.js";
import type { GrayAreaQuestion } from "../workflow/gray-areas.js";

/**
 * Convert a PIL gray-area question into the clarifier's round-question shape.
 * The first option is treated as the recommended default (matches the
 * convention used by detectGrayAreas).
 */
export function grayAreaToRoundQuestion(g: GrayAreaQuestion): {
  question: string;
  why: string;
  suggestions: string[];
  recommended: string;
  isRequired: boolean;
} {
  return {
    question: g.question,
    why: `Gray area: ${g.dimension} dimension is unspecified.`,
    suggestions: g.options,
    recommended: g.options[0] ?? "",
    isRequired: true,
  };
}

/**
 * Resolve the concrete interview language from the council language setting +
 * the topic. Pinned locale → that locale; "english" → English; "auto" (default)
 * → detect from the topic (Vietnamese diacritics, mirroring
 * `detectReplyLanguageHint`). Returned as a concrete name so the clarify prompt
 * FORCES it (immune to an English "## Scope Research" block) and the escape-hatch
 * labels can be localized.
 */
const VI_DIACRITIC_RE = /[à-ỹÀ-Ỹ]/;
export function resolveInterviewLanguage(topic: string): string {
  const setting = getCouncilLanguage();
  if (setting && setting !== "auto" && setting !== "english") return setting;
  if (setting === "english") return "english";
  return VI_DIACRITIC_RE.test(topic ?? "") ? "vietnamese" : "english";
}

/**
 * The two escape-hatch options appended to every clarification card, localized to
 * the interview language so a Vietnamese interview doesn't show English buttons.
 * `lang` is a concrete language name; anything not recognized as Vietnamese falls
 * back to English labels (the LLM-authored question itself is still localized).
 * When `lang` is undefined the historical English-label pair is kept byte-
 * identical so existing callers/tests are unaffected.
 */
function escapeHatchOptions(lang?: string): CouncilQuestionOption[] {
  const isVi = typeof lang === "string" && /vietnamese|tiếng việt/i.test(lang.trim());
  if (isVi) {
    return [
      { label: "Nhập câu trả lời", description: "Nhập câu trả lời tự do", value: "", kind: "freetext" as const },
      { label: "Thảo luận thêm", description: "Thảo luận thêm trước khi trả lời", value: "", kind: "chat" as const },
    ];
  }
  if (lang === undefined) {
    // Historical default preserved byte-identical (EN label + VN description).
    return [
      { label: "Type something", description: "Nhập câu trả lời tự do", value: "", kind: "freetext" as const },
      { label: "Chat about this", description: "Thảo luận thêm trước khi trả lời", value: "", kind: "chat" as const },
    ];
  }
  return [
    { label: "Type something", description: "Type a free-form answer", value: "", kind: "freetext" as const },
    { label: "Chat about this", description: "Discuss before answering", value: "", kind: "chat" as const },
  ];
}

export interface ClarifyOptionsResult {
  options: CouncilQuestionOption[];
  /**
   * Index of the agent's recommended option, or undefined when the agent did
   * not provide a recommendation. The card uses this to decide whether to
   * show the "(Recommended)" tag — it stays hidden when undefined.
   */
  defaultIndex?: number;
}

/**
 * Convert legacy `suggestions: string[]` into the new options schema with
 * standard "Type something" / "Chat about this" escape-hatches appended.
 *
 * The card UI uses `kind` to decide how to handle each option:
 *  - choice   → submit value as-is
 *  - freetext → open inline text input
 *  - chat     → pause council and let user discuss before answering
 *
 * If `recommended` is provided AND matches one of the suggestions, the
 * returned `defaultIndex` points to it. Otherwise `defaultIndex` is omitted
 * so the UI knows to suppress the "(Recommended)" tag.
 */
export function buildClarifyOptions(
  suggestions: string[] | undefined,
  recommended?: string,
  lang?: string,
): ClarifyOptionsResult {
  const choices: CouncilQuestionOption[] = (suggestions ?? [])
    .filter((s) => typeof s === "string" && s.trim().length > 0)
    .map((s) => ({ label: s.trim(), value: s.trim(), kind: "choice" as const }));

  const options: CouncilQuestionOption[] = [...choices, ...escapeHatchOptions(lang)];

  let defaultIndex: number | undefined;
  if (typeof recommended === "string" && recommended.trim().length > 0) {
    const target = recommended.trim().toLowerCase();
    const idx = choices.findIndex((opt) => opt.value.toLowerCase() === target);
    if (idx !== -1) defaultIndex = idx;
  }

  return { options, defaultIndex };
}

/**
 * Model-designed option object: a choice the user picks between, carrying its
 * own explanation. `recommended:true` marks the pre-selected default. This is
 * the richer shape the clarifier prompt now asks for so every choice shows a
 * per-option "why" (not just the question-level `why`).
 */
export interface ClarifyOptionSpec {
  label: string;
  description?: string;
  recommended?: boolean;
}

/**
 * Build council options from the model's richer `{label, description,
 * recommended}` objects, preserving each choice's explanation as `description`
 * and pointing `defaultIndex` at the option the model flagged `recommended`
 * (falling back to the first when none is flagged). The same "Type something" /
 * "Chat about this" escape-hatches are appended as in `buildClarifyOptions`.
 * Pure + exported for unit testing.
 */
export function buildClarifyOptionsRich(specs: ClarifyOptionSpec[] | undefined, lang?: string): ClarifyOptionsResult {
  const cleaned = (specs ?? []).filter(
    (s): s is ClarifyOptionSpec => !!s && typeof s.label === "string" && s.label.trim().length > 0,
  );
  const choices: CouncilQuestionOption[] = cleaned.map((s) => ({
    label: s.label.trim(),
    value: s.label.trim(),
    kind: "choice" as const,
    ...(typeof s.description === "string" && s.description.trim().length > 0
      ? { description: s.description.trim() }
      : {}),
  }));

  const options: CouncilQuestionOption[] = [...choices, ...escapeHatchOptions(lang)];

  let defaultIndex: number | undefined;
  const recIdx = cleaned.findIndex((s) => s.recommended === true);
  if (recIdx !== -1) defaultIndex = recIdx;

  return { options, defaultIndex };
}
