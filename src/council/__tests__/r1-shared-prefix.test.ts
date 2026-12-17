/**
 * R1 — every call one model makes within one council starts with the same
 * byte-identical shared block (the council's stable inputs), so a provider
 * prompt cache can reuse it from the second call on.
 *
 * Measured before R1 (task-F4F5-report.md, scripts/bench/council-prefix-measure.ts):
 * consecutive same-model calls shared 0-23 tokens, because each builder opened
 * with its own persona sentence and the brief sat at a different offset.
 *
 * Serialization matches the wire order every council provider path uses:
 * `system` (OpenAI Responses `instructions`, chat `system`, Anthropic system)
 * then the user prompt.
 */
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { describe, expect, it } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import { buildCouncilSharedParts, renderCouncilBriefHead, splitCouncilSystem } from "../council-brief.js";
import { evaluateResearchNeed } from "../debate.js";
import { selectTaskAwarePanel } from "../panel-select.js";
import {
  buildDebatePlanPrompt,
  buildFollowupPrompt,
  buildLeaderEvaluationPrompt,
  buildOpeningPrompt,
  buildResponsePrompt,
  buildRoundSummaryPrompt,
  buildSynthesisPrompt,
} from "../prompts.js";
import type { ClarifiedSpec, CouncilLLM } from "../types.js";
import { bareSpec, fullSpec, GUARDED_SHAPE, PLAN, STANCE_A, STANCE_B, STANCE_C } from "./fixtures/r1-prompt-cases.js";

/** The shared block as one text (head + rest) — the production parts joined. */
const buildCouncilSharedBlock = (spec: Parameters<typeof buildCouncilSharedParts>[0]): string =>
  buildCouncilSharedParts(spec).join("");

type Rendered = { system: string; prompt: string };
// Char view of the text a provider sees: the system messages' text in order
// (fix round 2 splits the block itself into two messages), then the prompt.
// Per-message identity is asserted in r1-system-split.test.ts.
const wire = (r: Rendered) => `${splitCouncilSystem(r.system).join("")}\n${r.prompt}`;

function commonPrefix(a: string, b: string): string {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return a.slice(0, i);
}

async function drain(gen: AsyncGenerator<StreamChunk, unknown, unknown>): Promise<void> {
  let r = await gen.next();
  while (!r.done) r = await gen.next();
}

async function researchNeedCall(spec: ClarifiedSpec, conversationContext: string): Promise<Rendered> {
  let cap: Rendered = { system: "", prompt: "" };
  const llm = {
    generate: async (_m: string, system: string, prompt: string) => {
      cap = { system, prompt };
      return '{"needsResearch": false, "reason": "x"}';
    },
  } as unknown as CouncilLLM;
  await drain(evaluateResearchNeed(spec, "leader-model", conversationContext, llm, false));
  return cap;
}

async function panelSelectCall(topic: string): Promise<Rendered> {
  let cap: Rendered = { system: "", prompt: "" };
  const llm = {
    generate: async (_m: string, system: string, prompt: string) => {
      cap = { system, prompt };
      return '{"members":[{"model":"member-a"},{"model":"member-b"}]}';
    },
  } as unknown as CouncilLLM;
  await drain(
    selectTaskAwarePanel({
      topic,
      pool: [
        { model: "member-a", tier: "balanced", provider: "p1", description: "balanced reasoner" },
        { model: "member-b", tier: "fast", provider: "p2", description: "fast coder" },
      ],
      leaderModelId: "leader-model",
      llm,
    }),
  );
  return cap;
}

/** One council's calls for member A and for the leader, built from one spec. */
async function councilCalls(spec: ClarifiedSpec) {
  const language = "auto";
  const opening = buildOpeningPrompt({
    speakerRole: "implement",
    partnerRole: "verify",
    speakerStance: STANCE_A,
    partnerStance: STANCE_B,
    spec,
    outputShape: GUARDED_SHAPE,
    conversationContext: "CONVERSATION plus research findings",
    language,
  });
  const respB = buildResponsePrompt({
    speakerRole: "implement",
    partnerRole: "verify",
    speakerStance: STANCE_A,
    partnerStance: STANCE_B,
    speakerPosition: "A1",
    partnerPosition: "B1",
    spec,
    language,
  });
  const respC = buildResponsePrompt({
    speakerRole: "implement",
    partnerRole: "research",
    speakerStance: STANCE_A,
    partnerStance: STANCE_C,
    speakerPosition: "A1",
    partnerPosition: "C1",
    spec,
    language,
  });
  const summary = (round: number) =>
    buildRoundSummaryPrompt(`round ${round} exchanges`, spec.problemStatement, round, language, spec);
  const follow = (round: number) =>
    buildFollowupPrompt({
      speakerRole: "implement",
      partnerRole: "verify",
      speakerStance: STANCE_A,
      partnerStance: STANCE_B,
      partnerPosition: `B${round}`,
      speakerLastPosition: `A${round - 1}`,
      round,
      runningSummary: `summary after round ${round - 1}`,
      spec,
      language,
      leaderDirective: `directive for round ${round}`,
    });
  const evalArgs = { spec, language, participants: ["Cost Auditor", "Quality Skeptic"] };
  const eval1 = buildLeaderEvaluationPrompt({ ...evalArgs, exchangeLogs: "round 1 debate", round: 1 });
  const eval2 = buildLeaderEvaluationPrompt({
    ...evalArgs,
    exchangeLogs: "round 2 debate",
    round: 2,
    priorVerdicts: spec.successCriteria.map((c) => ({ criterion: c, met: false, deferred: false, evidence: "open" })),
    verifiedEvidence: "- [CONFIRMED via read_file:src/council/prompts.ts:416] builder exists",
  });
  const synthesis = buildSynthesisPrompt({
    spec,
    finalPositions: "**Cost Auditor**: final",
    allExchanges: "all exchanges",
    debatePlan: PLAN,
    outputStyle: "concise",
    language,
    verifiedEvidence: "- [CONFIRMED via read_file:src/council/prompts.ts:416] builder exists",
  });
  return {
    member: { opening, respB, respC, sum1: summary(1), f2: follow(2), f3: follow(3) },
    leader: {
      need: await researchNeedCall(spec, "CONVERSATION"),
      plan: buildDebatePlanPrompt(spec),
      eval1,
      eval2,
      synthesis,
    },
  };
}

describe.each([
  ["full spec (constraints, scope, parent context, stack lock)", fullSpec],
  ["bare spec (no constraints, scope or parent context)", bareSpec],
])("R1 shared prefix — %s", (_label, makeSpec) => {
  const spec = makeSpec();
  const block = buildCouncilSharedBlock(spec);

  it("the shared block carries the stable inputs and no per-call values", () => {
    expect(block).toContain(`Problem: ${spec.problemStatement}`);
    for (const c of spec.successCriteria) expect(block).toContain(c);
    if (spec.parentContext) expect(block).toContain(spec.parentContext);
    for (const perCall of ["Round", "Cost Auditor", "Quality Skeptic", "Product Owner", "opening", "evaluat"]) {
      expect(block).not.toContain(perCall);
    }
    // A function of the spec alone: same spec → same bytes.
    expect(buildCouncilSharedBlock(makeSpec())).toBe(block);
  });

  const pairs: Array<[string, (c: Awaited<ReturnType<typeof councilCalls>>) => [Rendered, Rendered]]> = [
    ["member: opening → round-1 response", (c) => [c.member.opening, c.member.respB]],
    ["member: response(partner B) → response(partner C)", (c) => [c.member.respB, c.member.respC]],
    ["member: round-1 response → round-1 summary", (c) => [c.member.respB, c.member.sum1]],
    ["member: round-1 summary → round-2 follow-up", (c) => [c.member.sum1, c.member.f2]],
    ["member: round-1 response → round-2 follow-up", (c) => [c.member.respB, c.member.f2]],
    ["member: round-2 follow-up → round-3 follow-up", (c) => [c.member.f2, c.member.f3]],
    ["leader: research_need → plan_debate", (c) => [c.leader.need, c.leader.plan]],
    ["leader: plan_debate → round-1 eval", (c) => [c.leader.plan, c.leader.eval1]],
    ["leader: round-1 eval → round-2 eval", (c) => [c.leader.eval1, c.leader.eval2]],
    ["leader: round-2 eval → synthesis", (c) => [c.leader.eval2, c.leader.synthesis]],
  ];
  it.each(pairs)("%s shares the whole shared block", async (_name, pick) => {
    const [a, b] = pick(await councilCalls(spec));
    expect(wire(a).startsWith(block)).toBe(true);
    expect(wire(b).startsWith(block)).toBe(true);
    expect(commonPrefix(wire(a), wire(b)).length).toBeGreaterThanOrEqual(block.length);
  });
});

describe("R1 shared prefix — panel_select runs before the spec exists", () => {
  it("shares the brief head (problem statement) with the next leader call when the topic is the problem statement", async () => {
    // Skip-clarification path (plan review): spec = buildSpecFromTopic(topic),
    // so problemStatement === topic. Constraints, criteria, scope and the
    // parent context do not exist yet at panel selection (council/index.ts).
    const spec = fullSpec();
    const panel = await panelSelectCall(spec.problemStatement);
    const need = await researchNeedCall(spec, "CONVERSATION");
    const head = renderCouncilBriefHead(spec.problemStatement);
    expect(wire(panel).startsWith(head)).toBe(true);
    expect(commonPrefix(wire(panel), wire(need))).toBe(head);
  });
});

describe("R1 shared block size at plan-review scale", () => {
  it("a 20,000-char problem statement yields a shared block of at least 1,024 tokens", () => {
    const spec = { ...fullSpec(), problemStatement: "word ".repeat(4_000) };
    expect(spec.problemStatement.length).toBe(20_000);
    expect(encode(buildCouncilSharedBlock(spec)).length).toBeGreaterThanOrEqual(1_024);
  });
});
