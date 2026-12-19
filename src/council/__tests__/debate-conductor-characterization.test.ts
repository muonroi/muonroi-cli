/**
 * Characterization of the leader-conductor helpers in debate.ts
 * (runGroundingVerify, zeroEngagementCriteria, runEscalationPrompt) ahead of the
 * council split (docs/superpowers/plans/2026-12-19-council-split.md, Task 7).
 * Pins the arms the rest of the suite never takes; current behaviour, not a spec.
 */
import { describe, expect, it } from "vitest";
import type { CouncilStanceRow, StreamChunk } from "../../types/index.js";
import { runEscalationPrompt, runGroundingVerify, zeroEngagementCriteria } from "../debate.js";
import type { IsolatedTaskRunner } from "../types.js";

async function drain<R>(gen: AsyncGenerator<StreamChunk, R, unknown>): Promise<{ chunks: StreamChunk[]; value: R }> {
  const chunks: StreamChunk[] = [];
  let res = await gen.next();
  while (!res.done) {
    chunks.push(res.value);
    res = await gen.next();
  }
  return { chunks, value: res.value };
}

describe("runGroundingVerify", () => {
  it("truncates the debaters' claims at 6000 chars", async () => {
    const prompts: string[] = [];
    const runner = (async (req: { prompt: string }) => {
      prompts.push(req.prompt);
      return { success: true, output: "  [CONFIRMED via a.ts:1]  " };
    }) as unknown as IsolatedTaskRunner;
    const outcomes: string[] = [];
    const out = await runGroundingVerify(
      runner,
      "m",
      "Q?",
      "c".repeat(7000),
      () => {},
      (o) => outcomes.push(o),
    );
    expect(out).toBe("[CONFIRMED via a.ts:1]");
    expect(outcomes).toEqual(["ok"]);
    expect(prompts[0]).toContain(`## Debaters' claims\n${"c".repeat(6000)}\n…[truncated]\n\n## Instructions`);
    expect(prompts[0]).not.toContain("c".repeat(6001));
  });

  it("reports a non-Error throw by its String() form and returns empty", async () => {
    const traces: string[] = [];
    const outcomes: string[] = [];
    const runner = (async () => {
      throw "plain failure";
    }) as unknown as IsolatedTaskRunner;
    const out = await runGroundingVerify(
      runner,
      "m",
      "Q?",
      "claims",
      (t) => traces.push(t),
      (o) => outcomes.push(o),
    );
    expect(out).toBe("");
    expect(outcomes).toEqual(["failed"]);
    expect(traces).toContain("[grounding-verify] threw: plain failure");
  });
});

describe("zeroEngagementCriteria", () => {
  it("never reports a row with no roster columns", () => {
    const rows = [
      { criterion: "A", met: false, stances: {} },
      { criterion: "B", met: false, stances: { architect: null, qa: null } },
      { criterion: "C", met: false, stances: { architect: "for", qa: null } },
    ] as unknown as CouncilStanceRow[];
    expect(zeroEngagementCriteria(rows, [])).toEqual([1]);
  });
});

describe("runEscalationPrompt edge answers", () => {
  const base = { openCriteria: ["A"], pinnedUnmet: 1, stuck: true, atAbsoluteMax: false };

  it("falls through to accept when no headroom is left although atAbsoluteMax was false", async () => {
    const { chunks, value } = await drain(
      runEscalationPrompt({ ...base, currentMax: 8, respondToQuestion: async () => "escalate_extend" }),
    );
    expect(value).toEqual({ action: "accept", grantedRounds: 0 });
    expect(chunks.some((c) => c.type === "content" && String(c.content).includes("Accepted the current outcome"))).toBe(
      true,
    );
  });

  it("treats an undefined answer as accept", async () => {
    const { value } = await drain(
      runEscalationPrompt({ ...base, currentMax: 3, respondToQuestion: async () => undefined as unknown as string }),
    );
    expect(value).toEqual({ action: "accept", grantedRounds: 0 });
  });
});
