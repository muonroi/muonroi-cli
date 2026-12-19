/**
 * Characterization of the round-budget helpers in debate.ts
 * (shouldGrantRoundExtension, resolveDebateRoundBudget, and the private
 * absoluteMaxRounds / roundOfCeiling reached through runEscalationPrompt) ahead
 * of the council split (docs/superpowers/plans/2026-12-19-council-split.md,
 * Task 6). Pins the `/ideal`-scope arms the rest of the suite never takes.
 */
import { describe, expect, it } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import { runInIdealScope, scopeGeneratorToIdealRun } from "../../utils/ideal-run-scope.js";
import { resolveDebateRoundBudget, runEscalationPrompt, shouldGrantRoundExtension } from "../debate.js";

async function drain<R>(gen: AsyncGenerator<StreamChunk, R, unknown>): Promise<{ chunks: StreamChunk[]; value: R }> {
  const chunks: StreamChunk[] = [];
  let res = await gen.next();
  while (!res.done) {
    chunks.push(res.value);
    res = await gen.next();
  }
  return { chunks, value: res.value };
}

const grant = {
  round: 3,
  maxRounds: 3,
  effectiveCeiling: Number.POSITIVE_INFINITY,
  leaderAskedExtend: true,
  autoRemedy: false,
};

describe("shouldGrantRoundExtension inside /ideal", () => {
  it("requires progress within the last 2 rounds", () => {
    expect(runInIdealScope(() => shouldGrantRoundExtension({ ...grant, roundsSinceProgress: 2 }))).toBe(false);
    expect(runInIdealScope(() => shouldGrantRoundExtension({ ...grant, roundsSinceProgress: 1 }))).toBe(true);
  });

  it("does not apply the progress rule outside /ideal", () => {
    expect(shouldGrantRoundExtension({ ...grant, effectiveCeiling: 8, roundsSinceProgress: 5 })).toBe(true);
  });
});

describe("resolveDebateRoundBudget inside /ideal", () => {
  it("keeps the planned count with no kind cap and no ceiling", () => {
    expect(runInIdealScope(() => resolveDebateRoundBudget("decision", 6))).toEqual({
      maxRounds: 6,
      effectiveCeiling: Number.POSITIVE_INFINITY,
      kindCapped: false,
    });
    expect(runInIdealScope(() => resolveDebateRoundBudget(undefined, 0))).toEqual({
      maxRounds: 3,
      effectiveCeiling: Number.POSITIVE_INFINITY,
      kindCapped: false,
    });
  });
});

describe("runEscalationPrompt extend — round ceiling display", () => {
  const base = { openCriteria: ["A"], pinnedUnmet: 1, stuck: true, atAbsoluteMax: false };

  it("inside /ideal grants past 8 and shows no ceiling", async () => {
    const { chunks, value } = await drain(
      scopeGeneratorToIdealRun(
        runEscalationPrompt({ ...base, currentMax: 9, respondToQuestion: async () => "escalate_extend" }),
      ),
    );
    expect(value).toEqual({ action: "extend", grantedRounds: 2 });
    const line = chunks.find((c) => c.type === "content")?.content ?? "";
    expect(line).toContain("User extended debate by 2 rounds (now 11)");
  });

  it("outside /ideal shows the ceiling and the singular noun for one round", async () => {
    const { chunks, value } = await drain(
      runEscalationPrompt({ ...base, currentMax: 7, respondToQuestion: async () => "escalate_extend" }),
    );
    expect(value).toEqual({ action: "extend", grantedRounds: 1 });
    const line = chunks.find((c) => c.type === "content")?.content ?? "";
    expect(line).toContain("User extended debate by 1 round (now 8/8)");
  });
});
