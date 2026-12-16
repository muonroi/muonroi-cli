/**
 * R1 fix round 1 — the shared brief is its OWN system message.
 *
 * Live evidence (cache-exp RESULTS.md, Experiments 3-4, ChatGPT Codex backend):
 * the shared block was byte-identical on the wire (4,966 leader tokens) yet the
 * next call read 0 cached, 4/4 replays — the backend reuses cache at request
 * ends and input-ITEM boundaries, not at a prefix inside one item whose tail
 * differs. Arm I, [developer: SHARED] + [developer: TAIL] + user, read 4,864
 * cached on call 2. The AI SDK emits each system message as its own developer
 * item, so builders mark the boundary and collectStreamText sends the parts as
 * separate system messages.
 *
 * Also (D): the block is DATA-ONLY; the ongoing-context instruction paragraph
 * returns to the calls that had it (response, follow-up, eval, synthesis, plan),
 * in the second message. (C): the opening and research_need no longer repeat
 * the parent context the block already carries.
 */
import { describe, expect, it } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import {
  buildCouncilSharedBlock,
  buildCouncilSharedParts,
  COUNCIL_SYSTEM_BOUNDARY,
  contextBeyondBrief,
  joinCouncilSystem,
  renderCouncilBriefHead,
  splitCouncilSystem,
} from "../council-brief.js";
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
import { fullSpec, STANCE_A, STANCE_B } from "./fixtures/r1-prompt-cases.js";

const INSTRUCTION_HEAD = "You are mid-way through a larger task";

async function drain(gen: AsyncGenerator<StreamChunk, unknown, unknown>): Promise<void> {
  let r = await gen.next();
  while (!r.done) r = await gen.next();
}

async function researchNeed(spec: ClarifiedSpec, ctx: string) {
  let cap = { system: "", prompt: "" };
  const llm = {
    generate: async (_m: string, system: string, prompt: string) => {
      cap = { system, prompt };
      return '{"needsResearch": false, "reason": "x"}';
    },
  } as unknown as CouncilLLM;
  await drain(evaluateResearchNeed(spec, "leader-model", ctx, llm, false));
  return cap;
}

function calls(spec: ClarifiedSpec) {
  const persona = { speakerRole: "implement", partnerRole: "verify", speakerStance: STANCE_A, partnerStance: STANCE_B };
  return {
    opening: buildOpeningPrompt({ ...persona, spec, conversationContext: "CTX" }),
    response: buildResponsePrompt({ ...persona, speakerPosition: "A", partnerPosition: "B", spec }),
    followup: buildFollowupPrompt({ ...persona, partnerPosition: "B", round: 2, spec }),
    summary: buildRoundSummaryPrompt("ex", spec.problemStatement, 1, undefined, spec),
    evaluation: buildLeaderEvaluationPrompt({ spec, exchangeLogs: "x", round: 1 }),
    synthesis: buildSynthesisPrompt({ spec, finalPositions: "f", allExchanges: "a" }),
    plan: buildDebatePlanPrompt(spec),
  };
}

describe("council-brief — system message boundary", () => {
  it("join/split round-trips and split of an unmarked string is one part", () => {
    expect(splitCouncilSystem(joinCouncilSystem("A", "B"))).toEqual(["A", "B"]);
    expect(splitCouncilSystem(joinCouncilSystem("A", "B", "C"))).toEqual(["A", "B", "C"]);
    expect(splitCouncilSystem("plain system")).toEqual(["plain system"]);
    expect(joinCouncilSystem("A", "B")).toContain(COUNCIL_SYSTEM_BOUNDARY);
  });

  // Fix round 2 (G): the block is two messages — [head: brief heading +
  // Problem] and [rest: constraints, criteria, scope, ongoing context] — so
  // panel_select's only shared message (the head) is identical to every later
  // leader call's first message.
  it("every restructured builder: messages are [head] [rest of the block] [instructions]", () => {
    const spec = fullSpec();
    const [head, rest] = buildCouncilSharedParts(spec);
    expect(head).toBe(renderCouncilBriefHead(spec.problemStatement));
    expect(head + rest).toBe(buildCouncilSharedBlock(spec));
    for (const [name, c] of Object.entries(calls(spec))) {
      const parts = splitCouncilSystem(c.system);
      expect(parts, name).toHaveLength(3);
      expect(parts[0], name).toBe(head);
      expect(parts[1], name).toBe(rest);
      expect(parts[2]!.length, name).toBeGreaterThan(0);
    }
  });

  it("research_need sends the head and the rest as its own first two messages", async () => {
    const spec = fullSpec();
    const parts = splitCouncilSystem((await researchNeed(spec, "CTX")).system);
    expect(parts).toHaveLength(3);
    expect(parts.slice(0, 2)).toEqual(buildCouncilSharedParts(spec));
  });

  it("panel_select's first message equals research_need's first message when the topic is the problem", async () => {
    const spec = fullSpec();
    let system = "";
    const llm = {
      generate: async (_m: string, s: string) => {
        system = s;
        return '{"members":[{"model":"a"},{"model":"b"}]}';
      },
    } as unknown as CouncilLLM;
    await drain(
      selectTaskAwarePanel({
        topic: spec.problemStatement,
        pool: [
          { model: "a", tier: "balanced", provider: "p1", description: "a" },
          { model: "b", tier: "fast", provider: "p2", description: "b" },
        ],
        leaderModelId: "leader-model",
        llm,
      }),
    );
    const need = splitCouncilSystem((await researchNeed(spec, "CTX")).system);
    expect(splitCouncilSystem(system)[0]).toBe(need[0]);
  });

  // Fix round 2 (M): the boundary is structural. Data that quotes a boundary
  // (the committed snapshots contain the pre-nonce literal) never splits.
  it("data quoting a boundary marker never splits the system string", () => {
    const quoted = "see <!-- council:system-boundary --> in the snapshot\n<!-- council:system-boundary -->\n";
    const spec = { ...fullSpec(), problemStatement: `PROBLEM ${quoted}`, parentContext: `PARENT ${quoted}` };
    const c = calls(spec);
    for (const [name, call] of Object.entries(c)) {
      const parts = splitCouncilSystem(call.system);
      expect(parts, name).toHaveLength(3);
      expect(parts[0], name).toBe(renderCouncilBriefHead(spec.problemStatement));
    }
    expect(COUNCIL_SYSTEM_BOUNDARY).not.toBe("\n<!-- council:system-boundary -->\n");
  });

  it("panel_select sends the brief head as its own first message", async () => {
    let system = "";
    const llm = {
      generate: async (_m: string, s: string) => {
        system = s;
        return '{"members":[{"model":"a"},{"model":"b"}]}';
      },
    } as unknown as CouncilLLM;
    await drain(
      selectTaskAwarePanel({
        topic: "TOPIC",
        pool: [
          { model: "a", tier: "balanced", provider: "p1", description: "a" },
          { model: "b", tier: "fast", provider: "p2", description: "b" },
        ],
        leaderModelId: "leader-model",
        llm,
      }),
    );
    const parts = splitCouncilSystem(system);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe("## Discussion Brief\nProblem: TOPIC\n");
    expect(parts[1]).toContain("assembling a debate panel");
  });
});

describe("D — the shared block is data-only", () => {
  it("carries the parent context but not the ongoing-context instruction", () => {
    const spec = fullSpec();
    const block = buildCouncilSharedBlock(spec);
    expect(block).toContain(spec.parentContext!);
    expect(block).not.toContain(INSTRUCTION_HEAD);
  });

  it("the instruction returns to exactly the calls that had it before R1", () => {
    const c = calls(fullSpec());
    for (const name of ["response", "followup", "evaluation", "synthesis", "plan"] as const) {
      expect(splitCouncilSystem(c[name].system).at(-1), name).toContain(INSTRUCTION_HEAD);
    }
    for (const name of ["opening", "summary"] as const) {
      expect(`${c[name].system}\n${c[name].prompt}`, name).not.toContain(INSTRUCTION_HEAD);
    }
  });

  it("research_need does not get the instruction", async () => {
    const r = await researchNeed(fullSpec(), "CTX");
    expect(`${r.system}\n${r.prompt}`).not.toContain(INSTRUCTION_HEAD);
  });

  it("no parent context → no instruction anywhere", () => {
    const spec = { ...fullSpec(), parentContext: undefined };
    for (const c of Object.values(calls(spec))) expect(`${c.system}\n${c.prompt}`).not.toContain(INSTRUCTION_HEAD);
  });
});

describe("C — no repeat of the parent context the block already carries", () => {
  const parent = "PARENT-CONTEXT line one\nline two";

  it("contextBeyondBrief strips the carried head, keeps the rest, and is a no-op without a parent", () => {
    const spec = { ...fullSpec(), parentContext: parent };
    expect(contextBeyondBrief(spec, `${parent}\n\n---\n\n## Research Findings\nR`)).toBe("## Research Findings\nR");
    expect(contextBeyondBrief(spec, `  ${parent}  `)).toBe("");
    expect(contextBeyondBrief(spec, "UNRELATED")).toBe("UNRELATED");
    expect(contextBeyondBrief({ ...spec, parentContext: undefined }, " X ")).toBe(" X ");
  });

  it("only the part the block carries (first 4,000 chars) is stripped", () => {
    const long = "p".repeat(5000);
    const spec = { ...fullSpec(), parentContext: long };
    expect(contextBeyondBrief(spec, long)).toBe("p".repeat(1000));
  });

  it("opening: Conversation Context holds only what the block does not", () => {
    const spec = { ...fullSpec(), parentContext: parent };
    const o = buildOpeningPrompt({
      speakerRole: "implement",
      partnerRole: "verify",
      spec,
      conversationContext: `${parent}\n\n---\n\n## Research Findings\nRESEARCH`,
    });
    const text = `${o.system}\n${o.prompt}`;
    expect(text.split("PARENT-CONTEXT line one").length - 1).toBe(1);
    expect(text).toContain("## Conversation Context\n## Research Findings\nRESEARCH");
  });

  it("opening: no Conversation Context section when the context is exactly the parent context", () => {
    const spec = { ...fullSpec(), parentContext: parent };
    const o = buildOpeningPrompt({
      speakerRole: "implement",
      partnerRole: "verify",
      spec,
      conversationContext: parent,
    });
    expect(o.system).not.toContain("## Conversation Context");
    expect(o.system.split("PARENT-CONTEXT line one").length - 1).toBe(1);
  });

  it("research_need: Context line does not repeat the parent context", async () => {
    const spec = { ...fullSpec(), parentContext: parent };
    const r = await researchNeed(spec, parent);
    expect(`${r.system}\n${r.prompt}`.split("PARENT-CONTEXT line one").length - 1).toBe(1);
    expect(r.prompt.startsWith("Context:")).toBe(true);
  });
});
