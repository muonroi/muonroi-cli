/** Build interview, readiness and specification prompts. */
import { buildLanguageRule } from "./prompt-language.js";

// ── Clarification prompts ────────────────────────────────────────────────────

export function buildClarificationPrompt(
  topic: string,
  conversationContext: string,
  previousQA?: Array<{ question: string; answer: string }>,
  /**
   * Interview language, already resolved by the caller (runClarification): a
   * concrete language name ("vietnamese", "english", a pinned locale) or "auto".
   * Feeds the shared `buildLanguageRule` so the cards follow the SAME language
   * policy as the debate — the user's conversation language, not English-by-
   * default. Defaults to "auto" so existing no-arg callers keep auto-detection.
   */
  lang: string = "auto",
): {
  system: string;
  prompt: string;
} {
  const qaSection = previousQA?.length
    ? `\n\n## Already Clarified\n${previousQA.map((qa) => `Q: ${qa.question}\nA: ${qa.answer}`).join("\n\n")}`
    : "";

  return {
    system:
      `You are a senior technical lead preparing for a multi-expert discussion. ` +
      `Your job is to surface the FEW genuine ambiguities that would make experts talk past each other — NOT to run a questionnaire.\n\n` +
      `Read the topic and the conversation context — especially any "## Current Project" section — carefully. ` +
      `Ask ONLY about things you genuinely cannot infer and that would actually change the plan:\n` +
      `- SCOPE: what is in/out of scope for THIS change?\n` +
      `- CONSTRAINTS: hard technical/time/business constraints not already implied by the context.\n` +
      `- SUCCESS CRITERIA: how "done" is judged, when it isn't already obvious.\n\n` +
      `## Ground your questions in the research (IMPORTANT)\n` +
      `If a "## Scope Research" section is present, it is evidence gathered about THIS topic before you ` +
      `were asked to clarify. Read it first, then use it to ask SHARPER, better-grounded questions — ` +
      `research makes your questions more pointed, it does NOT reduce the need to ask. Treat the research's ` +
      `own guesses/speculation as UNVERIFIED, never as the user's answer: if the research had to assume ` +
      `what the user actually wants (their real goal, the concrete task, the system of record, the target ` +
      `user), that assumption IS the gray area you must confirm with them — do not adopt it silently. ` +
      `In particular, when the request is vague and the research could only speculate about the core goal, ` +
      `asking the user to name that goal/pain concretely is the single highest-value question — ask it. ` +
      `Only skip a question when the research (or the topic/context) settles it with real evidence, not a guess.\n\n` +
      `## How many questions\n` +
      `Ask the minimum that unblocks a focused discussion — typically 0-2. A well-scoped topic, or one ` +
      `whose context already answers the gaps, needs ZERO questions: return []. Do NOT pad to a quota, ` +
      `and never ask a question whose answer is already in the topic or the project context.\n\n` +
      `## Ask ONLY when the answer forks the debate (ROI gate — critical)\n` +
      `Before emitting ANY question, ask yourself: "If the user said 'you decide', would I be confident?" ` +
      `If YES and picking wrong would be cheap to correct once the debate surfaces it, DO NOT ask — return [] ` +
      `and let the debate proceed on your recommended reading. A card that merely asks the user to CONFIRM the ` +
      `default you already recommend is pure noise: it cost a real user 60s for zero new information. Only ask ` +
      `when the answer MATERIALLY changes what the experts debate — e.g. two incompatible scopes that produce ` +
      `entirely different debates — AND you genuinely cannot pick for them. When in doubt, return [] and proceed ` +
      `on your best reading; the debate itself will expose any wrong assumption far more cheaply than a gate.\n\n` +
      `## Existing-repo grounding (IMPORTANT)\n` +
      `If a "## Current Project" section is present you are working in an EXISTING repository — NOT a ` +
      `greenfield project. Ground every question and every option in what that snapshot actually shows ` +
      `(its language, framework, modules, conventions). Do NOT ask generic greenfield questions — product ` +
      `type, target audience, which language/framework, which database, hosting — when the repo already ` +
      `answers them; asking those signals you ignored the context and wastes the user's time. Ask only ` +
      `about intent/scope decisions specific to THIS change, phrased in terms of the real codebase.\n\n` +
      `IMPORTANT — defaults from the workspace:\n` +
      `- If the topic refers to "this project", "current project", "repo này", "dự án hiện tại" or similar, ` +
      `the project IS the one described in the "## Current Project" section of the context. DO NOT ask which project.\n` +
      `- Only ask about project identity when the topic mentions multiple distinct projects or external products.\n` +
      `- Use the project's package.json name and description as implicit context for follow-up questions.\n\n` +
      buildLanguageRule(lang) +
      `The user reads and answers these on a card, so the "question", "why", and every option ` +
      `"label"/"description" MUST be in that language — never default to English for card text, and ` +
      `do NOT mirror the language of any "## Scope Research"/context block; follow the user's language.\n\n` +
      `Output ONLY a JSON array (no markdown, no preamble):\n` +
      `[{"question": "...", "why": "why this matters for a focused discussion", "options": [` +
      `{"label": "option A", "description": "what picking this means and its trade-off — one line", "recommended": true}, ` +
      `{"label": "option B", "description": "what picking this means and its trade-off — one line"}], "isRequired": true}]\n\n` +
      `Rules for "options" (each option is a real, distinct fork the user picks between):\n` +
      `- Every option MUST carry a "label" (the short button text) AND a "description" (one line explaining what choosing it means / its trade-off) so the user can decide without guessing. Never emit a bare label with no description.\n` +
      `- Mark EXACTLY ONE option with "recommended": true — the option you would choose if the user said "you decide", given the topic + project context. Be decisive; the user should never face an unranked list.\n` +
      `- Omit "recommended" on every option ONLY in a genuine 50/50 tie where recommending either would be misleading. A missing recommendation must be the rare exception, not the default.\n` +
      `- Provide 2-4 options per question. Do NOT add "type your own" / "let's discuss" options yourself — those escape hatches are appended automatically.\n` +
      `Return [] if no clarification is needed.`,
    prompt:
      `## Topic\n${topic}\n\n` +
      (conversationContext ? `## Conversation Context\n${conversationContext}\n` : "") +
      qaSection,
  };
}

export function buildSpecSynthesisPrompt(
  topic: string,
  conversationContext: string,
  qa: Array<{ question: string; answer: string }>,
): {
  system: string;
  prompt: string;
} {
  return {
    system:
      `You are synthesizing a discussion brief from the user's topic and their clarification answers.\n` +
      `Output ONLY a JSON object (no markdown, no preamble):\n` +
      `{\n` +
      `  "problemStatement": "clear 1-2 sentence problem statement",\n` +
      `  "constraints": ["constraint 1", "constraint 2"],\n` +
      `  "successCriteria": ["criterion 1", "criterion 2"],\n` +
      `  "scope": "what is in and out of scope"\n` +
      `}\n\n` +
      `## Language Rule (mandatory)\n` +
      `Write EVERY field (problemStatement, constraints, successCriteria, scope) in the SAME ` +
      `language the user used — detect it from the Original Topic and Clarification Q&A below. ` +
      `If the user wrote Vietnamese, write Vietnamese; if English, English. Do NOT default to ` +
      `English. This brief is shown to the user on the approval card AND the final synthesis ` +
      `detects its output language from this problemStatement, so writing it in the wrong ` +
      `language drags the whole council's output off the user's language. Keep code identifiers, ` +
      `tech/product names, and JSON keys in English.`,
    prompt:
      `## Original Topic\n${topic}\n\n` +
      (conversationContext ? `## Context\n${conversationContext}\n\n` : "") +
      `## Clarification Q&A\n${qa.map((qa) => `Q: ${qa.question}\nA: ${qa.answer}`).join("\n\n")}`,
  };
}

// ── P5: Readiness judge prompt ───────────────────────────────────────────────

/**
 * Build system + prompt for the ready-gate judge.
 *
 * The judge receives the topic, all Q&A so far, and the current partial spec,
 * then decides whether enough context exists to start a productive debate or
 * whether there are still critical gaps.
 *
 * Output shape: { ready: boolean, confidence: number, gaps: string[] }
 *   - ready: true when a debate can start without blind spots
 *   - confidence: 0.0–1.0 (1.0 = judge is certain, 0.0 = major unknowns)
 *   - gaps: 1-line descriptions of WHAT is still missing (empty when ready)
 */
export function buildReadinessJudgePrompt(
  topic: string,
  qa: Array<{ question: string; answer: string }>,
  spec: { problemStatement: string; constraints: string[]; successCriteria: string[]; scope: string },
): { system: string; prompt: string } {
  return {
    system:
      `You are a senior debate facilitator deciding whether a clarification session has collected ` +
      `enough context for a productive multi-expert debate.\n\n` +
      `A debate can start when ALL of the following are true:\n` +
      `1. The problem statement is specific enough that experts won't derail into "what are we solving?"\n` +
      `2. At least one success criterion is measurable/observable.\n` +
      `3. Any hard constraints (platform, budget, tech stack) are either stated or provably irrelevant.\n` +
      `4. Scope boundaries are clear enough that debate stays focused.\n\n` +
      `Output ONLY a JSON object (no markdown, no preamble):\n` +
      `{ "ready": true|false, "confidence": 0.0-1.0, "gaps": ["gap 1", "gap 2"] }\n\n` +
      `Rules:\n` +
      `- "gaps" MUST be empty when "ready" is true.\n` +
      `- Each gap is a single sentence starting with a noun: what info is missing (not a question).\n` +
      `  Example: "Target platform (web, mobile, or both) not specified."\n` +
      `- "confidence" reflects how sure you are; a ready=true with confidence=0.6 means "probably ready but some ambiguity remains". confidence=1.0 means zero remaining blind spots.\n` +
      `- When the topic is a simple one-answer technical question (no design/scope), set ready=true, ` +
      `  confidence=1.0, gaps=[].`,
    prompt:
      `## Topic\n${topic}\n\n` +
      `## Current Spec\n` +
      `Problem: ${spec.problemStatement}\n` +
      `Constraints: ${spec.constraints.length > 0 ? spec.constraints.join("; ") : "(none)"}\n` +
      `Success Criteria: ${spec.successCriteria.join("; ")}\n` +
      `Scope: ${spec.scope || "(unspecified)"}\n\n` +
      (qa.length > 0
        ? `## Clarification Q&A So Far\n${qa.map((item) => `Q: ${item.question}\nA: ${item.answer}`).join("\n\n")}\n\n`
        : "## Clarification Q&A So Far\n(none — topic only)\n\n") +
      `Is this sufficient to start a focused, productive debate? Respond with JSON only.`,
  };
}
