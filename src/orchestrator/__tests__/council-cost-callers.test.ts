/**
 * FC3 — the two in-turn council callers hand the council's spend to whoever reads the result.
 *
 *  - convene_council: the synthesis spliced back as the tool result carries the one-line
 *    `Council cost: $X.XX (cache Y%)` (and the budget stop).
 *  - the inline plan/verify review callback hands cost + budgetStop to the review (next to
 *    `degraded`); a budget stop is NOT degraded.
 */
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import type { CouncilMemoryRecord } from "../../council/types.js";
import type { StreamChunk } from "../../types/index.js";
import { runConveneCouncil, runWorkflowReviewCouncil } from "../tool-engine.js";

const COST = { usd: 0.97, inputTokens: 1000, cachedInputTokens: 410, outputTokens: 50, byPhase: {} };

function fakeDeps(record: Partial<CouncilMemoryRecord> | undefined, synthesis: string | null) {
  let last: string | null = null;
  const councilManager = {
    get lastSynthesis() {
      return last;
    },
    setLastSynthesis(v: string | null) {
      last = v;
    },
  };
  const deps = {
    councilManager,
    runCouncilV2: async function* (_topic: string, opts: { onCouncilRecord?: (r: CouncilMemoryRecord) => void }) {
      yield { type: "content", content: "debating" } as StreamChunk;
      if (record) opts.onCouncilRecord?.({ degraded: [], ...record } as CouncilMemoryRecord);
      councilManager.setLastSynthesis(synthesis);
      yield { type: "done" } as StreamChunk;
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: structural fake of the two deps the helpers read
  return deps as any;
}

async function drain<T>(gen: AsyncGenerator<StreamChunk, T, unknown>) {
  const chunks: StreamChunk[] = [];
  let r = await gen.next();
  while (!r.done) {
    chunks.push(r.value);
    r = await gen.next();
  }
  return { chunks, value: r.value };
}

const userModelMessage: ModelMessage = { role: "user", content: "hi" };

describe("convene_council result carries the council cost line", () => {
  it("appends `Council cost: $X.XX (cache Y%)` under the synthesis spliced as the tool result, and drops the terminal done", async () => {
    const { chunks, value } = await drain(
      runConveneCouncil(fakeDeps({ cost: COST }, "The synthesis."), "topic", {
        userModelMessage,
        externalTopic: false,
      }),
    );
    expect(value.spliceValue).toBe("The synthesis.\n\nCouncil cost: $0.97 (cache 41%)");
    expect(chunks.map((c) => c.type)).toEqual(["content"]);
  });

  it("names the budget stop in that line", async () => {
    const { value } = await drain(
      runConveneCouncil(
        fakeDeps({ cost: COST, budgetStop: { atUsd: 2.6, budgetUsd: 2.5, skipped: ["mid_research"] } }, "S."),
        "topic",
        { userModelMessage, externalTopic: false },
      ),
    );
    expect(value.spliceValue).toContain(
      "Council cost: $0.97 (cache 41%) — budget $2.50 exceeded at $2.60; skipped: mid_research",
    );
  });

  it("an empty synthesis stays the could-not-conclude fallback (no cost line on nothing)", async () => {
    const { value } = await drain(
      runConveneCouncil(fakeDeps({ cost: COST }, null), "topic", {
        userModelMessage,
        externalTopic: false,
        reason: "why",
      }),
    );
    expect(value.spliceValue).toBe(
      "[Council could not produce a conclusion for: why. Proceed using your own judgment.]",
    );
  });
});

describe("F3c — convene_council result shows the DEGRADED marker", () => {
  const steps = [
    { phase: "panel_select", reason: "insufficient_quota", severity: "degraded" as const },
    { phase: "research_need", reason: "blip", severity: "recovered" as const },
  ];

  it("prefixes the spliced result with `DEGRADED: <steps>` (degrading phases only) when the record is degraded", async () => {
    const { value } = await drain(
      runConveneCouncil(fakeDeps({ degraded: steps, cost: COST }, "The synthesis."), "topic", {
        userModelMessage,
        externalTopic: false,
      }),
    );
    expect(value.spliceValue.startsWith("DEGRADED: panel_select")).toBe(true);
    expect(value.spliceValue).not.toContain("research_need");
    expect(value.spliceValue).toContain("The synthesis.");
    expect(value.spliceValue).toContain("Council cost: $0.97");
  });

  it("a healthy, recovered-only or budget-stopped council has no DEGRADED line", async () => {
    for (const record of [
      { cost: COST },
      { degraded: [steps[1]!], cost: COST },
      { cost: COST, budgetStop: { atUsd: 2.6, budgetUsd: 2.5, skipped: ["mid_research"] } },
    ]) {
      const { value } = await drain(
        runConveneCouncil(fakeDeps(record, "The synthesis."), "topic", { userModelMessage, externalTopic: false }),
      );
      expect(value.spliceValue).not.toContain("DEGRADED");
    }
  });
});

describe("inline plan/verify review council hands cost + budgetStop to the review", () => {
  it("returns cost and budgetStop beside the synthesis, and does not invent a degraded marker", async () => {
    const budgetStop = { atUsd: 2.6, budgetUsd: 2.5, skipped: ["grounding_verify"] };
    const out = await runWorkflowReviewCouncil(
      fakeDeps({ cost: COST, budgetStop }, "verdict text"),
      "topic",
      undefined,
      undefined,
      "contract",
    );
    expect(out).toEqual({ synthesis: "verdict text", cost: COST, budgetStop });
  });

  it("keeps `degraded` when the record has it, alongside cost", async () => {
    const degraded = [{ phase: "panel_select", reason: "quota", severity: "degraded" as const }];
    const out = await runWorkflowReviewCouncil(fakeDeps({ cost: COST, degraded }, "s"), "topic", undefined, undefined);
    expect(out).toMatchObject({ synthesis: "s", degraded, cost: COST });
  });

  it("stays a plain string when the council reported nothing", async () => {
    expect(await runWorkflowReviewCouncil(fakeDeps(undefined, "s"), "topic", undefined, undefined)).toBe("s");
  });
});
