/**
 * R1 fix round 2 (H) — detectRoleFromSystem tags a call's cost-log role from
 * its system prompt. Since R1 every council system string LEADS with the
 * shared data block (problem statement, parent context), so a problem that
 * mentions both "leader" and "council" tagged every member/eval call as
 * "leader". The role comes from the instruction part only.
 */
import { describe, expect, it } from "vitest";
import { joinCouncilSystem } from "../../council/council-brief.js";
import { buildFollowupPrompt, buildLeaderEvaluationPrompt, buildRoundSummaryPrompt } from "../../council/prompts.js";
import type { ClarifiedSpec } from "../../council/types.js";
import { detectRoleFromSystem } from "../sprint-runner.js";

const spec = {
  problemStatement: "Make the council leader cheaper: the leader should not judge every council round.",
  constraints: ["The council leader stays premium"],
  successCriteria: ["Per-call cost drops"],
  scope: "council",
  rawQA: [],
  parentContext: "The leader of the council was discussed earlier.",
} as unknown as ClarifiedSpec;

describe("detectRoleFromSystem ignores the council's shared data block", () => {
  // The shared block (problem, constraints, scope, parent context) mentions
  // both words; these calls' own instructions do not name the leader.
  it("a member follow-up whose brief mentions leader + council is not tagged leader", () => {
    const { system } = buildFollowupPrompt({
      speakerRole: "implement",
      partnerRole: "verify",
      partnerPosition: "B",
      round: 2,
      spec,
    });
    expect(detectRoleFromSystem(system)).not.toBe("leader");
  });

  it("a round summary whose brief mentions leader + council is not tagged leader", () => {
    const { system } = buildRoundSummaryPrompt("ex", spec.problemStatement, 1, undefined, spec);
    expect(detectRoleFromSystem(system)).not.toBe("leader");
  });

  it("an evaluation whose brief mentions leader + council is not tagged leader", () => {
    const { system } = buildLeaderEvaluationPrompt({ spec, exchangeLogs: "x", round: 1 });
    expect(detectRoleFromSystem(system)).not.toBe("leader");
  });

  it("instruction-part checks still work behind the data block", () => {
    expect(detectRoleFromSystem(joinCouncilSystem("DATA", "You are the leader of the council debate."))).toBe("leader");
    expect(detectRoleFromSystem(joinCouncilSystem("DATA", "You are the Product Owner."))).toBe("po");
  });
});
