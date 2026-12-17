/**
 * Council prompt-prefix measurement (task R1; method from task F4).
 *
 * Builds every council request with the REAL builders, serializes each one as
 * `system + "\n" + prompt` (the bytes a provider sees first: OpenAI Responses
 * `instructions`, chat `system`, Anthropic `system`, then the user message),
 * and reports, for each consecutive pair of calls made by the SAME model within
 * one council, the longest common character prefix tokenized with gpt-tokenizer
 * (o200k_base, a repo dependency). A provider prompt cache can only reuse that
 * shared prefix, so it is the upper bound on cache reuse between the two calls.
 *
 * Inputs are plan-review scale: a 20,000-char problem statement, an 8,000-char
 * conversation context (its trimmed text is the spec's parentContext, as in
 * council/index.ts), 2,000 chars of research findings for the openings.
 * Fixture text comes from tracked repo docs so the numbers are reproducible.
 *
 * Usage: bun scripts/bench/council-prefix-measure.ts
 * Leader calls panel_select and research_need run through their real exported
 * generators (selectTaskAwarePanel / evaluateResearchNeed) with a capturing LLM
 * stub; nothing reaches a network.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

// No breadcrumb writes from a measuring script.
process.env.MUONROI_COUNCIL_BREADCRUMBS = "0";

const ROOT = join(import.meta.dir, "..", "..");

interface Call {
  label: string;
  /** Input items in wire order: each system message, then the user prompt. */
  items: string[];
  /** The items joined with "\n" — the char-level view F4 measured. */
  text: string;
}

function fixtureText(files: string[], chars: number): string {
  let all = "";
  for (const f of files) all += `${readFileSync(join(ROOT, f), "utf8")}\n`;
  while (all.length < chars) all += all;
  return all.slice(0, chars);
}

function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function oneLine(s: string, n: number): string {
  return s.slice(0, n).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

async function main(): Promise<void> {
  const { encode } = await import("gpt-tokenizer/encoding/o200k_base");
  const tok = (s: string) => encode(s).length;

  const prompts = await import("../../src/council/prompts.js");
  const { evaluateResearchNeed } = await import("../../src/council/debate.js");
  const { selectTaskAwarePanel } = await import("../../src/council/panel-select.js");
  let sharedBlockOf: ((spec: unknown) => string) | undefined;
  // Fix round 1: a council system string carries several system messages
  // split by a boundary marker; each is its own input item on the wire.
  let splitSystem: (system: string) => string[] = (system) => [system];
  try {
    const brief = (await import("../../src/council/council-brief.js")) as {
      buildCouncilSharedParts?: (s: unknown) => string[];
    };
    const parts = brief.buildCouncilSharedParts;
    sharedBlockOf = parts ? (spec) => parts(spec).join("") : undefined;
    const split = (brief as { splitCouncilSystem?: (s: string) => string[] }).splitCouncilSystem;
    if (split) splitSystem = split;
  } catch (err) {
    // Pre-R1 tree: no shared-block module. Report "n/a" for its size.
    console.error(
      `[council-prefix-measure] shared-block module not loadable (pre-R1 layout): ${(err as Error).message}`,
    );
  }

  const problemStatement = fixtureText(
    ["docs/agent-harness/HARNESS-GUIDE.md", "docs/architecture/FLOW-PIPELINE.md"],
    20_000,
  );
  const conversationContext = fixtureText(["docs/cost/METERED-GATE.md"], 8_000);
  const research = fixtureText(["docs/architecture/PERMISSION-MODEL.md"], 2_000);
  const spec = {
    problemStatement,
    constraints: ["No new provider calls", "Keep council quality", "Provider-agnostic layout"],
    successCriteria: [
      "Every same-model call pair shares the brief",
      "No instruction text is lost",
      "Verified evidence still reaches evaluation and synthesis",
      "Existing council tests stay green",
    ],
    scope: "Council request builders only; provider adapters are out of scope.",
    rawQA: [],
    parentContext: conversationContext.trim(),
  };
  const language = "english";
  const stance = (name: string, lens: string) => ({ name, lens, focus: `Concrete focus for ${name}` });
  const A = { role: "implement", stance: stance("Cost Auditor", "what each call really costs on the wire") };
  const B = { role: "verify", stance: stance("Quality Skeptic", "what quality we lose when we cut") };
  const C = { role: "research", stance: stance("Product Owner", "what the user needs on day one") };
  const outputShape = {
    kind: "implementation_plan",
    sections: [{ key: "plan", heading: "Plan", prompt: "the plan", shape: "text" }],
    guardrails: ["cite the source for any numeric claim"],
  };
  const posA = fixtureText(["docs/cost/METERED-GATE.md"], 1_500);
  const posB = fixtureText(["docs/architecture/FLOW-PIPELINE.md"], 1_500);
  const posC = fixtureText(["docs/agent-harness/PROTOCOL.md"], 1_500);
  const exchange = `**Cost Auditor**: ${posA}\n\n**Quality Skeptic**: ${posB}`;
  const summarySource = (round: number) => `[Cost Auditor] (round ${round}): ${posA}\n\n[Quality Skeptic]: ${posB}`;
  const directive = "Focus: settle criterion 2. Still open: 2, 4.";
  const runningSummary = "- AGREED: brief first\n- DISPUTED: tools on the wire\n- NEW: summary model";

  // The 5th argument (spec) is what debate.ts passes since R1; a pre-R1 tree ignores it.
  const summary = (round: number) =>
    (prompts.buildRoundSummaryPrompt as (...a: unknown[]) => { system: string; prompt: string })(
      summarySource(round),
      problemStatement,
      round,
      language,
      spec,
    );

  // ── member A (one model) ────────────────────────────────────────────────
  const opening = prompts.buildOpeningPrompt({
    speakerRole: A.role,
    partnerRole: B.role,
    speakerStance: A.stance,
    partnerStance: B.stance,
    spec: spec as never,
    outputShape: outputShape as never,
    conversationContext: `${conversationContext}\n\n---\n\n## Research Findings\n${research}`,
    language,
  });
  const respB = prompts.buildResponsePrompt({
    speakerRole: A.role,
    partnerRole: B.role,
    speakerStance: A.stance,
    partnerStance: B.stance,
    speakerPosition: posA,
    partnerPosition: posB,
    spec: spec as never,
    language,
  });
  const respC = prompts.buildResponsePrompt({
    speakerRole: A.role,
    partnerRole: C.role,
    speakerStance: A.stance,
    partnerStance: C.stance,
    speakerPosition: posA,
    partnerPosition: posC,
    spec: spec as never,
    language,
  });
  const follow = (round: number) =>
    prompts.buildFollowupPrompt({
      speakerRole: A.role,
      partnerRole: B.role,
      speakerStance: A.stance,
      partnerStance: B.stance,
      partnerPosition: round === 2 ? posB : posC,
      speakerLastPosition: posA,
      round,
      runningSummary: `${runningSummary}\n- NEW (after round ${round - 1}): a fact`,
      spec: spec as never,
      language,
      leaderDirective: `${directive} (after round ${round - 1})`,
    });

  const ser = (p: { system: string; prompt: string }) => {
    const items = [...splitSystem(p.system), p.prompt];
    return { items, text: items.join("\n") };
  };
  const m: Record<string, Call> = {
    opening: { label: "opening", ...ser(opening) },
    respB: { label: "round-1 response(partner B)", ...ser(respB) },
    respC: { label: "round-1 response(partner C)", ...ser(respC) },
    sum1: { label: "round-1 summary", ...ser(summary(1)) },
    f2: { label: "round-2 follow-up", ...ser(follow(2)) },
    f3: { label: "round-3 follow-up", ...ser(follow(3)) },
  };

  // ── leader (one model) ──────────────────────────────────────────────────
  const captured: Array<{ system: string; prompt: string }> = [];
  const llm = {
    generate: async (_model: string, system: string, prompt: string) => {
      captured.push({ system, prompt });
      return captured.length === 1
        ? '{"members":[{"model":"member-a"},{"model":"member-b"}]}'
        : '{"needsResearch": true, "reason": "measure"}';
    },
  };
  const drain = async <T>(gen: AsyncGenerator<unknown, T, unknown>): Promise<T> => {
    let r = await gen.next();
    while (!r.done) r = await gen.next();
    return r.value;
  };
  await drain(
    selectTaskAwarePanel({
      topic: problemStatement,
      pool: [
        { model: "member-a", tier: "balanced", provider: "p1", description: "balanced reasoner" },
        { model: "member-b", tier: "fast", provider: "p2", description: "fast coder" },
      ],
      leaderModelId: "leader-model",
      llm: llm as never,
    }),
  );
  await drain(evaluateResearchNeed(spec as never, "leader-model", conversationContext, llm as never, false));
  const plan = prompts.buildDebatePlanPrompt(spec as never);
  const evalArgs = {
    spec: spec as never,
    exchangeLogs: exchange,
    language,
    participants: ["Cost Auditor", "Quality Skeptic"],
  };
  const eval1 = prompts.buildLeaderEvaluationPrompt({ ...evalArgs, round: 1 });
  const eval2 = prompts.buildLeaderEvaluationPrompt({
    ...evalArgs,
    round: 2,
    priorVerdicts: spec.successCriteria.map((c) => ({ criterion: c, met: false, deferred: false, evidence: "open" })),
    verifiedEvidence: "- CONFIRMED src/council/prompts.ts:416 builder exists",
  });
  const synth = prompts.buildSynthesisPrompt({
    spec: spec as never,
    finalPositions: `**Cost Auditor**: ${posA}`,
    allExchanges: exchange,
    language,
    verifiedEvidence: "- CONFIRMED src/council/prompts.ts:416 builder exists",
  });
  const l: Record<string, Call> = {
    panel: { label: "panel_select", ...ser(captured[0]!) },
    need: { label: "research_need (evaluate)", ...ser(captured[1]!) },
    plan: { label: "plan_debate", ...ser(plan) },
    e1: { label: "round-1 eval", ...ser(eval1) },
    e2: { label: "round-2 eval", ...ser(eval2) },
    synth: { label: "synthesis", ...ser(synth) },
  };

  const pairs: Array<[string, Call, Call]> = [
    ["member A", m.opening!, m.respB!],
    ["member A", m.respB!, m.respC!],
    ["member A", m.respB!, m.f2!],
    ["member A", m.respB!, m.sum1!],
    ["member A", m.sum1!, m.f2!],
    ["member A", m.f2!, m.f3!],
    ["member A", m.opening!, m.opening!],
    ["leader", l.panel!, l.need!],
    ["leader", l.need!, l.plan!],
    ["leader", l.plan!, l.e1!],
    ["leader", l.e1!, l.e2!],
    ["leader", l.e2!, l.synth!],
    ["leader", l.e1!, l.synth!],
  ];

  const shared = sharedBlockOf ? sharedBlockOf(spec) : undefined;
  console.log(
    `Shared block: ${shared ? `${tok(shared).toLocaleString("en-US")} tok (${shared.length.toLocaleString("en-US")} chars)` : "n/a (pre-R1 layout)"}`,
  );
  // Items = the system messages then the prompt, as sent to a provider whose
  // capability separateSystemMessages() is true (OpenAI Responses, Anthropic);
  // every other provider gets the system parts joined into one string.
  const head = m.opening!.items.length > 3 ? m.opening!.items[0]! : undefined;
  if (head) console.log(`Shared head (message[0]): ${tok(head).toLocaleString("en-US")} tok`);
  console.log("");
  console.log("| Pair | Shared prefix | Call sizes | message[0] identical | Leading identical items | Diverges at |");
  console.log("|---|---|---|---|---|---|");
  for (const [who, a, b] of pairs) {
    // Per-ITEM identity: the ChatGPT backend reuses cache at input-item
    // boundaries (cache-exp Experiments 3-4), so what counts is how many
    // leading items are byte-identical, not the char prefix inside one item.
    let lead = 0;
    while (lead < Math.min(a.items.length, b.items.length) && a.items[lead] === b.items[lead]) lead++;
    const leadTok = tok(a.items.slice(0, lead).join("\n"));
    const first = a.items[0] === b.items[0] ? `yes (${tok(a.items[0]!).toLocaleString("en-US")} tok)` : "no";
    const n = commonPrefixLength(a.text, b.text);
    const sharedTok = tok(a.text.slice(0, n));
    const diverge =
      n >= Math.min(a.text.length, b.text.length) && a.text.length === b.text.length
        ? "none"
        : `\`${oneLine(a.text.slice(n), 28)}\` vs \`${oneLine(b.text.slice(n), 28)}\``;
    console.log(
      `| ${who}: ${a.label} → ${b.label} | **${sharedTok.toLocaleString("en-US")} tok** | ${tok(a.text).toLocaleString("en-US")} / ${tok(b.text).toLocaleString("en-US")} | ${first} | ${lead} of ${a.items.length}/${b.items.length} (${leadTok.toLocaleString("en-US")} tok) | ${diverge} |`,
    );
  }
}

main().catch((err) => {
  console.error(
    `[council-prefix-measure] failed: ${(err as Error).message}`,
    (err as Error).stack?.split("\n").slice(0, 4),
  );
  process.exit(1);
});
