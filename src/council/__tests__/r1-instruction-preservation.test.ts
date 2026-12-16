/**
 * R1 — instruction preservation across the council prompt-layout change.
 *
 * `fixtures/r1-prompts-before.json` was rendered from R1_CASES by the builders
 * at HEAD 649be47b, BEFORE the layout change. R1 may only MOVE text: every
 * instruction line of every builder's old output must still be a line of its
 * new output (system + prompt). Two kinds of old line are exempt, each checked
 * in its own way:
 *   - a DATA line (contains a spec input value: problem, constraint, criterion,
 *     scope) — the brief is now rendered once in the shared block, so its old
 *     labelling may differ; every input value on that line must still appear;
 *   - a data HEADING listed in RELABELED_HEADINGS for that builder — a heading
 *     whose only job was to label data that now lives in the shared block.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StreamChunk } from "../../types/index.js";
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
import { DATA_VALUES, R1_CASES } from "./fixtures/r1-prompt-cases.js";

type Rendered = { system: string; prompt: string };
const BEFORE = JSON.parse(readFileSync(join(__dirname, "fixtures", "r1-prompts-before.json"), "utf8")) as Record<
  string,
  Record<string, Rendered>
>;

/**
 * Old lines that only labelled data now rendered once in the shared
 * "## Discussion Brief" block (problem / constraints / criteria / scope).
 */
const OLD_ONGOING =
  "You are mid-way through a larger task — this debate continues that work; it does not restart it. Treat every decision recorded below as settled input: build directly on it, and make your arguments advance the parent task from where it stands now. Do not reopen settled decisions, do not propose starting over, and do not wander onto any problem other than the one this step serves.";

/**
 * R1 fix round 1 (M3) — the only wording change: the ongoing-context
 * instruction moved out of the data block into the second system message, so
 * the context it points at is now ABOVE it ("recorded below" → "recorded
 * above"). The new line must be present instead.
 */
const REWORDED_LINES: ReadonlyMap<string, string> = new Map([
  [OLD_ONGOING, OLD_ONGOING.replace("recorded below", "recorded above")],
]);

const RELABELED_HEADINGS: Record<string, readonly string[]> = {
  synthesis: ["## Original Brief"],
  plan: ["## Topic", "## Constraints", "## Success Criteria", "## Scope", "- (none)", "(unspecified)"],
  panelSelect: ["## Task"],
};

async function drain(gen: AsyncGenerator<StreamChunk, unknown, unknown>): Promise<void> {
  let r = await gen.next();
  while (!r.done) r = await gen.next();
}

async function renderCurrent(builder: string, caseName: string): Promise<Rendered> {
  const cases = R1_CASES as unknown as Record<string, Record<string, Record<string, unknown>>>;
  const a = cases[builder]![caseName]!;
  switch (builder) {
    case "opening":
      return buildOpeningPrompt(a as never);
    case "response":
      return buildResponsePrompt(a as never);
    case "followup":
      return buildFollowupPrompt(a as never);
    case "evaluation":
      return buildLeaderEvaluationPrompt(a as never);
    case "synthesis":
      return buildSynthesisPrompt(a as never);
    case "plan":
      return buildDebatePlanPrompt(a as unknown as ClarifiedSpec);
    case "summary": {
      const s = a as { allExchanges: string; spec: ClarifiedSpec; round: number; language?: string };
      return buildRoundSummaryPrompt(s.allExchanges, s.spec.problemStatement, s.round, s.language, s.spec);
    }
    case "researchNeed": {
      let cap: Rendered = { system: "", prompt: "" };
      const llm = {
        generate: async (_m: string, system: string, prompt: string) => {
          cap = { system, prompt };
          return '{"needsResearch": false, "reason": "x"}';
        },
      } as unknown as CouncilLLM;
      const x = a as { spec: ClarifiedSpec; conversationContext: string };
      await drain(evaluateResearchNeed(x.spec, "leader-model", x.conversationContext, llm, false));
      return cap;
    }
    case "panelSelect": {
      let cap: Rendered = { system: "", prompt: "" };
      const llm = {
        generate: async (_m: string, system: string, prompt: string) => {
          cap = { system, prompt };
          return '{"members":[{"model":"member-a"},{"model":"member-b"}]}';
        },
      } as unknown as CouncilLLM;
      await drain(
        selectTaskAwarePanel({
          topic: (a as { topic: string }).topic,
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
    default:
      throw new Error(`unknown builder ${builder}`);
  }
}

const lines = (r: Rendered) =>
  `${r.system}\n${r.prompt}`
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

const allCases: Array<[string, string]> = Object.entries(BEFORE).flatMap(([b, cs]) =>
  Object.keys(cs).map((c) => [b, c] as [string, string]),
);

describe("R1 — every pre-R1 instruction line survives the layout change", () => {
  it("covers every builder the brief names", () => {
    expect(Object.keys(BEFORE).sort()).toEqual(
      [
        "evaluation",
        "followup",
        "opening",
        "panelSelect",
        "plan",
        "researchNeed",
        "response",
        "summary",
        "synthesis",
      ].sort(),
    );
  });

  it.each(allCases)("%s / %s", async (builder, caseName) => {
    const before = BEFORE[builder]![caseName]!;
    const after = await renderCurrent(builder, caseName);
    const afterText = `${after.system}\n${after.prompt}`;
    const afterLines = new Set(lines(after));
    const relabeled = new Set(RELABELED_HEADINGS[builder] ?? []);

    const lostInstructions: string[] = [];
    const lostData: string[] = [];
    for (const line of lines(before)) {
      if (afterLines.has(line) || relabeled.has(line)) continue;
      const reworded = REWORDED_LINES.get(line);
      if (reworded !== undefined) {
        if (!afterLines.has(reworded)) lostInstructions.push(line);
        continue;
      }
      const values = DATA_VALUES.filter((v) => line.includes(v));
      if (values.length > 0) {
        for (const v of values) if (!afterText.includes(v)) lostData.push(v);
        continue;
      }
      lostInstructions.push(line);
    }
    expect(lostInstructions).toEqual([]);
    expect(lostData).toEqual([]);
  });
});
