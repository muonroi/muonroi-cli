/**
 * S1c — grounding-verify rows reach the leader's judgement.
 *
 * Council probe 3 ($1.74): grounding-verify ran AFTER the rounds and was folded
 * only into evidence density, so neither the final round evaluation nor the
 * synthesis ever saw a CONFIRMED/REFUTED row. S1c adds a separate
 * "## Verified evidence" section to both prompts. Tests sniff prompt
 * substrings, so the section is ADDED in the per-call prompt tail and the
 * prompts carry no such section when no verified evidence exists. The golden
 * snapshots below were first recorded from the pre-S1c builders and
 * re-recorded for the R1 layout (shared brief block as its own system message);
 * the S1c property itself is asserted by the non-snapshot tests.
 */
import { describe, expect, it } from "vitest";
import { COUNCIL_SYSTEM_BOUNDARY } from "../council-brief.js";
import { runPlanning } from "../planner.js";
import { buildLeaderEvaluationPrompt, buildSynthesisPrompt, renderVerifiedEvidenceBlock } from "../prompts.js";
import type { ClarifiedSpec, CouncilLLM, DebateState } from "../types.js";

const spec: ClarifiedSpec = {
  problemStatement: "Decide whether the council should verify claims before judging.",
  constraints: ["No new provider calls."],
  successCriteria: ["Verified rows reach the evaluation.", "Prompts stay cache-stable."],
  scope: "backend",
  rawQA: [],
} as unknown as ClarifiedSpec;

/**
 * R1 fix round 2 (M): the system-message boundary carries a per-process nonce;
 * snapshots compare it as a fixed placeholder.
 */
function stableBoundary<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value).replaceAll(
      JSON.stringify(COUNCIL_SYSTEM_BOUNDARY).slice(1, -1),
      JSON.stringify("\n<!-- council:system-boundary -->\n").slice(1, -1),
    ),
  ) as T;
}

const ROWS =
  "- grounding-verify runs after the rounds [CONFIRMED via src/council/debate.ts:2734]\n" +
  "- verified rows feed the leader eval [REFUTED via src/council/prompts.ts:655]";

const evalBase = {
  spec,
  exchangeLogs: "**architect**: verify first.\n\n**qa**: agreed, but cost matters.",
  round: 2,
  priorVerdicts: [
    { criterion: "Verified rows reach the evaluation.", met: false, deferred: false, evidence: "not yet" },
    { criterion: "Prompts stay cache-stable.", met: true, deferred: false, evidence: "tail only" },
  ],
  participants: ["architect", "qa"],
} as const;

const synthBase = {
  spec,
  finalPositions: "**architect** (implement · m-a): verify first.",
  allExchanges: "### Discussion: architect ↔ qa\nverify first\n\nagreed",
} as const;

describe("S1c golden — no verified evidence → no Verified evidence section (R1 layout)", () => {
  it("leader evaluation prompt (golden)", () => {
    expect(stableBoundary(buildLeaderEvaluationPrompt({ ...evalBase }))).toMatchSnapshot();
  });

  it("synthesis prompt (golden)", () => {
    expect(stableBoundary(buildSynthesisPrompt({ ...synthBase }))).toMatchSnapshot();
  });

  it("explicit undefined / empty verified evidence equals the omitted field", () => {
    const evalOmitted = buildLeaderEvaluationPrompt({ ...evalBase });
    expect(buildLeaderEvaluationPrompt({ ...evalBase, verifiedEvidence: undefined })).toEqual(evalOmitted);
    expect(buildLeaderEvaluationPrompt({ ...evalBase, verifiedEvidence: "  " })).toEqual(evalOmitted);
    const synthOmitted = buildSynthesisPrompt({ ...synthBase });
    expect(buildSynthesisPrompt({ ...synthBase, verifiedEvidence: undefined })).toEqual(synthOmitted);
    expect(buildSynthesisPrompt({ ...synthBase, verifiedEvidence: "" })).toEqual(synthOmitted);
  });
});

describe("S1c — verified rows are fed as a separate section", () => {
  it("leader evaluation: rows land in the prompt tail; the cacheable system is untouched", () => {
    const base = buildLeaderEvaluationPrompt({ ...evalBase });
    const fed = buildLeaderEvaluationPrompt({ ...evalBase, verifiedEvidence: ROWS });
    expect(fed.system).toBe(base.system);
    expect(fed.prompt).toContain("## Verified evidence");
    expect(fed.prompt).toContain("[CONFIRMED via src/council/debate.ts:2734]");
    expect(fed.prompt).toContain("[REFUTED via src/council/prompts.ts:655]");
    // Additive: the transcript section is still there, after the evidence.
    expect(fed.prompt).toContain(`## Debate (Round 2)\n${evalBase.exchangeLogs}`);
    expect(fed.prompt.indexOf("## Verified evidence")).toBeLessThan(fed.prompt.indexOf("## Debate (Round 2)"));
  });

  it("synthesis: rows land in the prompt after the discussion; system untouched", () => {
    const base = buildSynthesisPrompt({ ...synthBase });
    const fed = buildSynthesisPrompt({ ...synthBase, verifiedEvidence: ROWS });
    expect(fed.system).toBe(base.system);
    expect(fed.prompt.startsWith(base.prompt)).toBe(true);
    expect(fed.prompt).toContain("## Verified evidence");
    expect(fed.prompt).toContain("[REFUTED via src/council/prompts.ts:655]");
  });

  it("renderVerifiedEvidenceBlock returns empty for no rows", () => {
    expect(renderVerifiedEvidenceBlock(undefined)).toBe("");
    expect(renderVerifiedEvidenceBlock("\n ")).toBe("");
    expect(renderVerifiedEvidenceBlock(ROWS)).toContain(ROWS);
  });
});

describe("S1c — runPlanning feeds DebateState.verifiedEvidence to the synthesis call", () => {
  async function synthesisPrompts(state: Partial<DebateState>): Promise<string[]> {
    const prompts: string[] = [];
    const llm = {
      generate: async (_model: string, _system: string, prompt: string) => {
        prompts.push(prompt);
        return '{"type":"decision","summary":"s","agreed":[],"tradeoffs":[],"recommendation":"r","nextActions":[]}\n---READABLE---\nok';
      },
      research: async () => "",
      debate: async () => ({ text: "", toolCalls: [] }),
    } as unknown as CouncilLLM;
    const full = { exchangeLogs: new Map([["a ↔ b", ["turn"]]]), active: [], roundCount: 1, ...state } as DebateState;
    const gen = runPlanning(full, spec, [], "fixture-model", async () => false, llm);
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      // drain
    }
    return prompts;
  }

  it("present → the synthesis prompt carries the verified rows", async () => {
    const [prompt] = await synthesisPrompts({ verifiedEvidence: ROWS });
    expect(prompt).toContain("## Verified evidence");
    expect(prompt).toContain("[CONFIRMED via src/council/debate.ts:2734]");
  });

  it("absent → no Verified evidence section", async () => {
    const [prompt] = await synthesisPrompts({});
    expect(prompt).not.toContain("Verified evidence");
  });
});

describe("Verified evidence header attributes judgement (fix round 1, M1)", () => {
  it("says citations were checked only for existence; REFUTED rows stay visible", () => {
    const block = renderVerifiedEvidenceBlock(ROWS);
    expect(block).toContain("checked only for existence");
    expect(block).toContain("not for");
    expect(block).toContain("verifier's judgement");
    expect(block).not.toContain("weigh these over");
    expect(block).toContain("[REFUTED via src/council/prompts.ts:655]");
  });
});
