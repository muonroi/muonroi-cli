/**
 * runCouncil goldens G4-G6 — everything after synthesis: the post-debate card
 * and its routes (retry, follow-up, refine, sprint plan lock, transition gate,
 * dissent), the implement → plan → review → execute handoff, persistence and
 * the finish (judge, Phase E, FLOW restore, stats banner, return value).
 * Records are built by council-golden.ts and must stay byte-identical across
 * the phase-2 split of council/index.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { COUNCIL_ANSWER_DISMISSED } from "../types.js";
import { defaultScript, GOOD_SYNTHESIS, type GoldenRecord, OUTCOME, runGolden } from "./council-golden.js";

vi.mock("../../storage/index.js", async (o) => (await import("./council-golden.js")).fakeStorage(await o()));
vi.mock("../../storage/sessions.js", async (o) => (await import("./council-golden.js")).fakeSessions(await o()));
vi.mock("../../product-loop/ideal-trace.js", async (o) =>
  (await import("./council-golden.js")).fakeIdealTrace(await o()),
);
vi.mock("../../ee/council-bridge.js", async (o) => (await import("./council-golden.js")).fakeEeBridge(await o()));
vi.mock("../../ee/intercept.js", async (o) => (await import("./council-golden.js")).fakeEeIntercept(await o()));
vi.mock("../../ee/judge.js", async (o) => (await import("./council-golden.js")).fakeJudge(await o()));
vi.mock("../../ee/phase-outcome.js", async (o) => (await import("./council-golden.js")).fakePhaseOutcome(await o()));
vi.mock("../../pil/pipeline.js", async (o) => (await import("./council-golden.js")).fakePipeline(await o()));
vi.mock("../../pil/llm-classify.js", async (o) => (await import("./council-golden.js")).fakeLlmClassify(await o()));
vi.mock("../../utils/settings.js", async (o) => (await import("./council-golden.js")).fakeSettings(await o()));
vi.mock("../../workflow/flags.js", async (o) => (await import("./council-golden.js")).fakeFlags(await o()));
vi.mock("../leader.js", async (o) => (await import("./council-golden.js")).fakeLeader(await o()));
vi.mock("../panel-select.js", async (o) => (await import("./council-golden.js")).fakePanelSelect(await o()));
vi.mock("../clarifier.js", async (o) => (await import("./council-golden.js")).fakeClarifier(await o()));
vi.mock("../context.js", async (o) => (await import("./council-golden.js")).fakeContext(await o()));
vi.mock("../spend-log.js", async (o) => (await import("./council-golden.js")).fakeSpendLog(await o()));
vi.mock("../debate-planner.js", async (o) => (await import("./council-golden.js")).fakeDebatePlanner(await o()));
vi.mock("../debate.js", async (o) => (await import("./council-golden.js")).fakeDebate(await o()));
vi.mock("../planner.js", async (o) => (await import("./council-golden.js")).fakePlanner(await o()));
vi.mock("../plan-phase.js", async (o) => (await import("./council-golden.js")).fakePlanPhase(await o()));
vi.mock("../plan-execution.js", async (o) => (await import("./council-golden.js")).fakePlanExecution(await o()));
vi.mock("../decisions-lock.js", async (o) => (await import("./council-golden.js")).fakeDecisionsLock(await o()));

const text = (r: GoldenRecord) => r.transcript.join("\n");
const postDebateCard = (r: GoldenRecord) => r.transcript.filter((l) => l.startsWith("question:post-debate:")).pop();

function withDebate(patch: (s: ReturnType<typeof defaultScript>) => Record<string, unknown>) {
  const s = defaultScript();
  const base = s.debateState;
  s.debateState = (spec, participants) => ({ ...base(spec, participants), ...patch(s) });
  return s;
}

describe("G4 — post-debate card and routes", () => {
  it("model next actions, answered on the card (no echo)", async () => {
    const s = defaultScript();
    s.synthesis = [
      {
        ...GOOD_SYNTHESIS,
        outcome: {
          ...OUTCOME,
          nextActions: [
            { action: "implement", label: "Build it", reason: "The decision is settled." },
            { action: "ask_followup", label: "Ask more", reason: "" },
          ],
        } as typeof OUTCOME,
      },
    ];
    const r = await runGolden(s, { answers: ["save_exit"], answeredByCard: true });
    expect(postDebateCard(r)).toContain("implement|choice|Build it");
    expect(r.postDebateActions).toEqual(["save_exit"]);
    expect(r).toMatchSnapshot();
  });

  it("synthesis failure → deterministic option set → retry_synthesis recovers", async () => {
    const s = defaultScript();
    s.synthesis = [
      { outcome: null, plan: null, synthesisText: "", synthesisFailReason: "leader stream closed" },
      GOOD_SYNTHESIS,
    ];
    const r = await runGolden(s, { answers: ["retry_synthesis"] });
    expect(postDebateCard(r)).toContain("retry_synthesis|choice|Retry Synthesis (compact)");
    expect(text(r)).toContain("Retrying synthesis with compact prompt");
    expect(r.ret).toBe(GOOD_SYNTHESIS.synthesisText);
    expect(r).toMatchSnapshot();
  });

  it("transition gate blocks implement on a partial panel and routes to a follow-up", async () => {
    const s = withDebate(() => ({}));
    const base = s.debateState;
    s.debateState = (spec, participants) => {
      const d = base(spec, participants);
      return { ...d, active: d.active.slice(0, 1) };
    };
    const r = await runGolden(s, { answers: ["implement"] });
    expect(text(r)).toContain("Council transition gate blocked `implement` because trust is degraded");
    expect(text(r)).toContain("Council answering follow-up using prior debate context");
    expect(r).toMatchSnapshot();
  });

  it("recorded dissent is offered and its pick re-argues the objection", async () => {
    const s = withDebate(() => ({
      finalStanceRows: [
        {
          criterion: "Latency budget",
          met: false,
          stances: { Analyst: "+", Critic: "-" },
          split: "tooling cost outweighs latency",
        },
      ],
    }));
    const r = await runGolden(s, { answers: ["ask_followup"] });
    expect(postDebateCard(r)).toContain("Re-run with Critic's objection as the topic");
    expect(r.calls.join("\n")).toContain("Re-argue Critic's standing objection");
    expect(r).toMatchSnapshot();
  });

  it("refine unresolved sections → Let's clarify → re-synthesis with the answers", async () => {
    const s = defaultScript();
    s.synthesis = [
      { ...GOOD_SYNTHESIS, outcome: { ...OUTCOME, sections: { findings: [] } } as typeof OUTCOME },
      GOOD_SYNTHESIS,
    ];
    const r = await runGolden(s, { answers: ["refine", "Use gRPC with deadlines"] });
    expect(text(r)).toContain("Let's clarify the unresolved aspects");
    expect(text(r)).toContain("Findings: Use gRPC with deadlines");
    expect(r).toMatchSnapshot();
  });

  it("typed follow-up text re-synthesizes with the question", async () => {
    const r = await runGolden(defaultScript(), { answers: ["What about streaming latency?"] });
    expect(r.calls.join("\n")).toContain("What about streaming latency?");
    expect(r).toMatchSnapshot();
  });

  it("Esc dismiss takes no action", async () => {
    const r = await runGolden(defaultScript(), { answers: [COUNCIL_ANSWER_DISMISSED] });
    expect(r.postDebateActions).toEqual([""]);
    expect(r).toMatchSnapshot();
  });

  it("unmet criteria → inconclusive card; empty submit takes the pinned follow-up", async () => {
    const s = withDebate(() => ({ finalCriteriaMet: [false] }));
    const r = await runGolden(s, { answers: [""] });
    expect(postDebateCard(r)).toContain("Keep working the 1 unmet criterion");
    expect(r.postDebateActions).toEqual(["ask_followup"]);
    expect(r).toMatchSnapshot();
  });

  it("no tagged claims → low-grounding follow-up pinned", async () => {
    const s = withDebate(() => ({ finalTaggedClaims: 0, finalEvidenceDensity: 0 }));
    const r = await runGolden(s, { answers: ["save_exit"] });
    expect(postDebateCard(r)).toContain("Raise confidence — have the council cite & verify");
    expect(r).toMatchSnapshot();
  });

  it("sprint planning: >=3 action items lock the plan on the fast path", async () => {
    const s = defaultScript();
    s.synthesis = [
      {
        ...GOOD_SYNTHESIS,
        outcome: {
          ...OUTCOME,
          sections: {
            findings: ["x"],
            actionItems: [
              "Write the proto",
              { step: "Generate stubs", owner_lens: "Analyst", time_estimate: "1h", depends_on: "none" },
              { step: "Wire the client", depends_on: ["Generate stubs"], acceptance_criteria: "calls succeed" },
              { owner_lens: "Critic" },
              42,
            ],
          },
        } as typeof OUTCOME,
      },
    ];
    const r = await runGolden(s, {
      options: { sprintPlanningMode: true, autoApprovePreflight: true, runDir: "run-dir" },
    });
    expect(text(r)).toContain("Plan locked: 5 action items committed");
    expect(r.stats.structuredActionItems).toHaveLength(5);
    expect(r.ret).toContain("Sprint plan locked (5 steps):");
    expect(r).toMatchSnapshot();
  });

  it("sprint planning: too few action items → plan re-synthesis", async () => {
    const s = defaultScript();
    s.synthesis = [
      { ...GOOD_SYNTHESIS, outcome: { ...OUTCOME, actionItems: ["only one"] } as typeof OUTCOME },
      { ...GOOD_SYNTHESIS, synthesisText: "## Plan\n- step one\n- step two" },
    ];
    const r = await runGolden(s, { options: { sprintPlanningMode: true } });
    expect(text(r)).toContain("Synthesizing sprint plan...");
    expect(r.calls.join("\n")).toContain('"planEmphasis":true');
    expect(r).toMatchSnapshot();
  });

  it("degraded run withdraws implement and refuses it when typed", async () => {
    const s = defaultScript();
    s.debateDegraded = [{ phase: "round_eval", reason: "leader timed out", severity: "degraded" }];
    const r = await runGolden(s, { answers: ["implement"], options: { runDir: "run-dir" } });
    expect(postDebateCard(r)).toContain("Stop — council degraded; rerun /council later");
    expect(text(r)).toContain("implement is unavailable for a degraded council");
    expect(r.writes.join("\n")).not.toContain("writeDecisionsLock");
    expect(r).toMatchSnapshot();
  });
});

describe("G5 — implement → plan → review → execute", () => {
  it("approve → execute_plan runs the phase loop and restores the FLOW gate", async () => {
    const r = await runGolden(defaultScript(), { answers: ["implement", "execute_plan"] });
    expect(r.postDebateActions).toEqual(["execute_plan"]);
    expect(r.writes).toContain("flow:planVerifyExists=false");
    expect(r).toMatchSnapshot();
  });

  it("execution throws → Plan execution stopped", async () => {
    const s = defaultScript();
    s.execution = new Error("golden: phase turn crashed");
    const r = await runGolden(s, { answers: ["implement", "execute_plan"] });
    expect(text(r)).toContain("Plan execution stopped: golden: phase turn crashed");
    expect(r).toMatchSnapshot();
  });

  it("planner failure saves the conclusion without executing", async () => {
    const s = defaultScript();
    s.planner = [{ ok: false, reason: "unparseable-output", message: "no JSON block" }];
    const r = await runGolden(s, { answers: ["implement"] });
    expect(text(r)).toContain("Saving the conclusion without executing.");
    expect(r.postDebateActions).toEqual(["save_exit"]);
    expect(r).toMatchSnapshot();
  });

  it("typed revisions until the revision budget is exhausted", async () => {
    const s = defaultScript();
    s.review = { verdict: "revise", concerns: ["tighten P0"] };
    const r = await runGolden(s, { answers: ["implement", "shorten P0", "add tests", "split P0"] });
    expect(text(r)).toContain("Revision budget exhausted");
    expect(r.calls.filter((c) => c.startsWith("runPlannerPhase:"))).toHaveLength(3);
    expect(r).toMatchSnapshot();
  });

  it("bare revisions converge and withdraw revise", async () => {
    const s = defaultScript();
    s.review = { verdict: "revise", concerns: ["tighten P0"] };
    const r = await runGolden(s, { answers: ["implement", "revise_plan"] });
    expect(text(r)).toContain("Revising without new instructions changed nothing");
    expect(r).toMatchSnapshot();
  });

  it("Esc on the post-plan card saves without executing", async () => {
    const r = await runGolden(defaultScript(), { answers: ["implement", COUNCIL_ANSWER_DISMISSED] });
    expect(r.calls.join("\n")).not.toContain("runPlanExecution");
    expect(r).toMatchSnapshot();
  });

  it("empty answer on the post-plan card takes its default (execute on approve)", async () => {
    const r = await runGolden(defaultScript(), { answers: ["implement", ""] });
    expect(r.postDebateActions).toEqual(["execute_plan"]);
    expect(r).toMatchSnapshot();
  });

  it("degraded review refuses a redraft", async () => {
    const s = defaultScript();
    s.review = { verdict: "revise", concerns: [], degraded: { phases: ["round_eval"] } };
    const r = await runGolden(s, { answers: ["implement", "revise_plan"] });
    expect(text(r)).toContain("Council degraded — rerun required; not redrafting.");
    expect(r).toMatchSnapshot();
  });
});

describe("G6 — persist and finish", () => {
  it("low judge confidence → NEEDS HUMAN REVIEW", async () => {
    const s = defaultScript();
    s.judge = { confidence: 0.3, reason: "thin evidence" };
    const r = await runGolden(s);
    expect(r.writes.join("\n")).toContain("[NEEDS HUMAN REVIEW] Council synthesis confidence: 30%");
    expect(r).toMatchSnapshot();
  });

  it("continue_session keeps the session open", async () => {
    const r = await runGolden(defaultScript(), { answers: ["continue_session"] });
    expect(r.writes.join("\n")).not.toContain("setStatus:");
    expect(r).toMatchSnapshot();
  });

  it("decisions lock written under runDir", async () => {
    const r = await runGolden(defaultScript(), { options: { runDir: "run-dir" } });
    expect(r.writes.join("\n")).toContain("writeDecisionsLock:sess-golden:run-dir:mock-leader");
    expect(r).toMatchSnapshot();
  });

  it("cancelled after the post-debate pick → no persistence", async () => {
    const ac = new AbortController();
    const r = await runGolden(defaultScript(), { signal: ac, abortOnPostDebateAction: true });
    expect(r.stats.bailReason).toContain("Council cancelled before persistence.");
    expect(r).toMatchSnapshot();
  });

  it("empty synthesis at the end of a full run → empty-synthesis bail reason, null return", async () => {
    const s = defaultScript();
    s.synthesis = [
      { outcome: OUTCOME, plan: null, synthesisText: "", synthesisFailReason: "leader returned prose only" },
    ];
    const r = await runGolden(s, { options: { suppressPostDebate: true } });
    expect(r.ret).toBeNull();
    expect(r.stats.bailReason).toContain("leader returned prose only");
    expect(r).toMatchSnapshot();
  });
});
