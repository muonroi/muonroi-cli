/** Render the final council synthesis prompt for the chosen output shape. */
import { buildCouncilSharedParts, joinCouncilSystem, ongoingContextInstruction } from "./council-brief.js";
import { buildStackLockSection } from "./decisions-lock.js";
import { buildSynthesisLanguageRule } from "./prompt-language.js";
import type { ClarifiedSpec, DebatePlan, OutputSection, OutputShape } from "./types.js";

/**
 * S1c — the grounding-verify pass's CONFIRMED/REFUTED rows, already validated
 * against the repo (citation-validate.ts), rendered as a separate section for
 * the leader evaluation and the synthesis. Kept OUT of the debate transcript
 * (exchangeLogs) and out of `system` so the cacheable prefix is unchanged.
 * Returns "" when there are no rows, so callers stay byte-identical to the
 * pre-S1c prompts whenever grounding-verify did not run or verified nothing.
 */
export function renderVerifiedEvidenceBlock(rows: string | undefined): string {
  const body = rows?.trim();
  if (!body) return "";
  return (
    `## Verified evidence\n` +
    `The verifier, an independent sub-agent, reports these checks of the debate's load-bearing claims. ` +
    `Its file citations were checked only for existence (the file exists and the line is within it), not for ` +
    `content: CONFIRMED / REFUTED is the verifier's judgement, not proof. A REFUTED row names evidence the ` +
    `verifier says contradicts a claim — address it rather than ignore it.\n` +
    `${body}\n\n`
  );
}

function shapeHint(s: OutputSection): string {
  if (s.shape === "list") return `["...", "..."]`;
  if (s.shape === "objectList") return `[{"key": "value"}, {"key": "value"}]`;
  return `"..."`;
}

/**
 * Per-shape Markdown rendering hint. Without this, the LLM emits inconsistent
 * shapes — sometimes a bulleted list of "field: value" strings, sometimes a
 * table, sometimes prose. The reader needs structured output to be scannable.
 *
 * objectList → Markdown table with one row per object, columns from the
 * object keys, header derived from the keys.
 * list       → standard bulleted list (`- item`).
 * text       → prose paragraph (no markup imposed).
 */
function renderHintFor(s: OutputSection): string {
  if (s.shape === "objectList") {
    return (
      `   Render as a Markdown table. Use the JSON object keys as columns. ` +
      `One row per object. Keep cells concise — ≤ 12 words per cell. ` +
      `If a field is a list (e.g. depends_on), join with ", ". ` +
      `If the table would exceed 4 columns, drop the least-informative column or split the section.`
    );
  }
  if (s.shape === "list") {
    return `   Render as a Markdown bulleted list — one bullet per JSON array item.`;
  }
  return `   Render as one prose paragraph — no bullets, no table.`;
}

/**
 * Synthesis prompt is now shape-driven. The leader's {@link DebatePlan} controls
 * which JSON sections the synthesizer emits and which Markdown headings render.
 * No keyword detection, no hardcoded enum.
 */
export function buildSynthesisPrompt(ctx: {
  spec: ClarifiedSpec;
  finalPositions: string;
  allExchanges: string;
  debatePlan?: DebatePlan;
  outputStyle?: string | null; // CQ-18: from PIL Layer 6 ctx.outputStyle
  refineContext?: string; // User answers from post-debate refinement askcard
  planEmphasis?: boolean; // If true, instruct LLM to produce a concrete action plan
  synthesisOutputContract?: string;
  /** Feature B — resolved council debate language (undefined → English). */
  language?: string;
  /**
   * S1c — validated grounding-verify rows (`DebateState.verifiedEvidence`).
   * Appended to the prompt after the discussion; omitted/empty → byte-identical
   * to the pre-S1c prompt.
   */
  verifiedEvidence?: string;
}): { system: string; prompt: string } {
  const shape = ctx.debatePlan?.outputShape;

  // Fallback shape — used only when the planner step failed or was skipped.
  const fallback: OutputShape = {
    kind: "decision",
    sections: [
      { key: "agreed", heading: "Agreed", prompt: "points participants converged on", shape: "list" },
      { key: "tradeoffs", heading: "Trade-offs", prompt: "real trade-offs identified", shape: "list" },
      { key: "recommendation", heading: "Recommendation", prompt: "decisive verdict", shape: "text" },
    ],
    guardrails: ["Be evidence-grounded; flag any claim that lacks support."],
  };
  const finalShape = shape ?? fallback;
  const intent = ctx.debatePlan?.intentSummary
    ? `\n## What the user actually asked for\n${ctx.debatePlan.intentSummary}\n`
    : "";

  const sectionLines = finalShape.sections.map((s) => `  "${s.key}": ${shapeHint(s)}, // ${s.prompt}`).join("\n");
  const headingLines = finalShape.sections.map((s) => `## ${s.heading}\n${renderHintFor(s)}`).join("\n");
  const guardrailBlock = finalShape.guardrails.length
    ? `\n## Guardrails\n${finalShape.guardrails.map((g) => `- ${g}`).join("\n")}\n`
    : "";

  // CQ-18: Respect PIL outputStyle from Layer 6 (concise/balanced/detailed)
  const styleDirective = ctx.outputStyle
    ? `Output style preference: ${ctx.outputStyle}. ` +
      (ctx.outputStyle === "concise"
        ? "Be brief and direct. Prefer bullet lists. Omit preamble."
        : ctx.outputStyle === "detailed"
          ? "Be thorough. Include rationale and evidence for each point."
          : "Balance clarity with completeness.") // balanced (default)
    : "";

  const stackLockForSynth = buildStackLockSection(ctx.spec);
  // De-robotize: for choice/plan outputs, force a single decisive recommendation
  // (mirrors the clarifier's mandatory-default rule). Scoped to decision/plan kinds
  // so evaluation/investigation/exploration shapes keep their neutral analytical tone.
  const decisiveness =
    finalShape.kind === "decision" || finalShape.kind === "implementation_plan"
      ? `\n## Decisiveness (recommendation/verdict)\n` +
        `Lead with the single choice you would make if the user said "you decide" — name it in the first sentence of the recommendation. ` +
        `Do NOT hedge with "it depends", "both have merits", or an unranked list of options; the user hired a panel to get a call, not a menu. ` +
        `If the debate genuinely did not converge, say so in one sentence and STILL give your best single recommendation plus the one condition that would change it.\n`
      : "";
  let system =
    `You are the team lead synthesizing a multi-specialist discussion. The panel has argued; now you rule. ` +
    `Work like an editor-in-chief: keep what survived scrutiny, cut what got refuted, credit the dissent worth keeping, ` +
    `and hand the user something they can act on without re-reading the debate.\n` +
    // Fix round 1 (M3): the ongoing-context instruction stays where the old
    // "## Original Brief" + ongoing block sat.
    (ongoingContextInstruction(ctx.spec) ? `\n${ongoingContextInstruction(ctx.spec)}` : "") +
    intent +
    (stackLockForSynth ? `\n${stackLockForSynth}\n` : "") +
    guardrailBlock +
    decisiveness +
    `\nProduce the answer the user actually asked for — do NOT default to an implementation plan ` +
    `unless the output shape explicitly asks for actionItems/plan. ` +
    `Stay grounded in what was actually said in the debate: you may sharpen and arbitrate, but never invent facts ` +
    `the specialists did not raise, and mark unverified claims explicitly.\n\n` +
    `A digest or claim supplied in the brief is not independent verification. ` +
    `Only claim an executed check when an actual tool result supports it; completion and acknowledgement do not establish correctness.\n\n` +
    buildSynthesisLanguageRule(ctx.language, !!ctx.synthesisOutputContract?.trim()) +
    (ctx.synthesisOutputContract?.trim()
      ? `## Caller-required final output\nFollow ONLY the following output contract. ` +
        `Do not add a default outcome envelope, action menu, or a second readable version.\n` +
        ctx.synthesisOutputContract
      : `Output TWO parts separated by the exact line \`---READABLE---\`:\n\n` +
        `**Part 1: JSON** — a single JSON object:\n` +
        `{\n` +
        `  "type": "${finalShape.kind}",\n` +
        `  "summary": "1-2 sentence executive summary in the user's native language",\n` +
        sectionLines +
        "\n" +
        `  "nextActions": [ /* 2-4 items, see the Next Actions rule below */ ]\n` +
        `}\n\n` +
        `## Next Actions (mandatory — YOU decide, do not default)\n` +
        `After reading this outcome, what should the user be offered to do NEXT? This depends ` +
        `entirely on WHY this debate happened — a bug investigation, an evaluation, a plan, and a ` +
        `decision each warrant DIFFERENT follow-ups. A fixed "accept / research / apply" menu is wrong. ` +
        `Choose 2-4 actions from this fixed vocabulary, ordered best-first (index 0 = your recommended ` +
        `default), writing each label/reason in the user's native language:\n` +
        `  - "implement" → the conclusion is ready to BUILD. Offer this whenever acting on the outcome ` +
        `means changing code — INCLUDING a decision to refactor / remove / add. The conclusion itself is ` +
        `the spec (no separate plan artifact needed); picking it loads that spec and carries it out ` +
        `through the normal workflow (plan → change → verify). Make it the recommended default (index 0) ` +
        `when the debate converged on a concrete, buildable decision. Label it with the ACTION (e.g. ` +
        `"Triển khai …" / "Implement …"), never "continue".\n` +
        `  - "continue_session" → return to the composer WITHOUT building. The user keeps DISCUSSING with ` +
        `this debate as context (their next message inherits the conclusion automatically). The right ` +
        `default for a pure evaluation / discussion whose deliverable is the analysis itself, or when the ` +
        `user should weigh in before any code change. This ALSO covers "ask a follow-up" — do NOT emit a ` +
        `separate follow-up action.\n` +
        `  - "save_exit" → the analysis IS the deliverable; save it and stop here.\n` +
        `Rules: choose from {"implement","continue_session","save_exit"}. Offer "implement" whenever the ` +
        `outcome is actionable in code (a build decision, an implementation_plan, or a bug investigation ` +
        `ready to fix) and make it index 0; otherwise lead with "continue_session". NEVER attach an ` +
        `implementation-flavoured label ("triển khai", "build", "fix now") to "continue_session" — if you ` +
        `mean build, the action MUST be "implement". Always include an escape ("save_exit" or ` +
        `"continue_session"). Emit each as ` +
        `{"action":"<id>","label":"<short button text>","reason":"<one line: why this fits THIS debate>"}.\n\n` +
        `**Part 2: Human-readable** — after \`---READABLE---\`, write in markdown with these headings (in this order):\n` +
        headingLines +
        `\n\nBe decisive but evidence-grounded — a verdict without evidence is noise; evidence without a verdict is homework handed back to the user.`);

  // R1 — the shared block (problem, constraints, criteria, scope, ongoing
  // context: the old "## Original Brief" section) leads; the style directive,
  // which used to lead, follows it.
  system = joinCouncilSystem(
    ...buildCouncilSharedParts(ctx.spec),
    (styleDirective ? `${styleDirective}\n\n` : "") + system,
  );

  let extraContext = "";
  const verifiedBlock = renderVerifiedEvidenceBlock(ctx.verifiedEvidence);
  if (verifiedBlock) {
    extraContext += `\n\n${verifiedBlock.trimEnd()}\n`;
  }
  if (ctx.refineContext) {
    extraContext += `
## User Refinements
${ctx.refineContext}
`;
  }
  if (ctx.planEmphasis && !ctx.synthesisOutputContract?.trim()) {
    extraContext += `
## Additional Instruction
The user has requested a concrete action plan with executable steps. Each action item MUST be an object with these fields:
  {
    "step": "<imperative action>",
    "owner_lens": "<which stance owns this — frontend / backend / architecture / etc>",
    "time_estimate": "<rough — e.g. '2h', '1d', '~30min'>",
    "depends_on": ["<step keys this requires>"] or [],
    "acceptance_criteria": "<how we know it's done>"
  }
Order action items by dependency: predecessors first, dependents after.
Risks MUST be objects with: {"description", "severity": "High|Medium|Low", "mitigation"}.
Do NOT emit loose strings for these fields — the user needs structured plan output.
`;
  }
  return {
    system,
    prompt: `Final positions:
${ctx.finalPositions}

Full discussion:
${ctx.allExchanges}${extraContext}`,
  };
}
