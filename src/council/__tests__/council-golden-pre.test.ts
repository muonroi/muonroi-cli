/**
 * runCouncil goldens G1-G3 — everything up to and including synthesis: roster,
 * brief (clarify → preflight), debate plan, launch card, debate, synthesis, and
 * every early bail on that path. Records are built by council-golden.ts and must
 * stay byte-identical across the phase-2 split of council/index.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { defaultScript, GOOD_SYNTHESIS, type GoldenRecord, runGolden } from "./council-golden.js";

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

describe("G1 — roster, brief, debate plan, launch card", () => {
  it("auto-promoted leader, healthy run, save_exit", async () => {
    const s = defaultScript();
    s.leader = { modelId: "mock-leader", promotedFrom: { modelId: "mock-small", tier: "balanced" } };
    const r = await runGolden(s);
    expect(text(r)).toContain("Leader auto-promoted within session provider: `mock-small` (balanced)");
    expect(text(r)).toContain("Council stats:");
    expect(r).toMatchSnapshot();
  });

  it("no reachable provider bails before the brief", async () => {
    const s = defaultScript();
    s.participants = s.participants.slice(0, 1);
    const r = await runGolden(s);
    expect(r.stats.bailReason).toContain("no-reachable-participants");
    expect(r.ret).toBeNull();
    expect(r).toMatchSnapshot();
  });

  it("task-aware panel pick replaces the roster and records the tier decision", async () => {
    const s = defaultScript();
    s.participants = [...s.participants, { role: "verify", model: "mock-c", position: "" }] as typeof s.participants;
    s.taskAwarePanel = [
      { role: "analyst", model: "mock-a" },
      { role: "verify", model: "mock-c" },
    ];
    const r = await runGolden(s, { options: { suppressPostDebate: true } });
    expect(text(r)).toContain("Panel: `mock-a`, `mock-c`");
    expect(r).toMatchSnapshot();
  });

  it("task-aware panel failure keeps the default roster and marks panel_select degraded", async () => {
    const s = defaultScript();
    s.taskAwarePanel = "throw";
    s.tierDecision = { source: "default_roster", kept: [], replaced: [] };
    const r = await runGolden(s, { options: { suppressPostDebate: true } });
    expect(r.stats.degraded).toEqual(["panel_select:degraded"]);
    expect(r).toMatchSnapshot();
  });

  it("cancelled before the brief (signal already aborted)", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runGolden(defaultScript(), { signal: ac });
    expect(text(r)).toContain("Council cancelled by user.");
    expect(r).toMatchSnapshot();
  });

  it("interactive clarify seeded by PIL, cancelled during clarification", async () => {
    const s = defaultScript();
    const ac = new AbortController();
    s.pil = { taskType: "research", domain: "backend", outputStyle: "balanced", grayAreas: ["Which transport?"] };
    s.abortInClarify = ac;
    const r = await runGolden(s, { signal: ac, options: { skipClarification: false } });
    expect(text(r)).toContain("Clarification seeded by PIL (1 gray-area question)");
    expect(r.stats.phases).toEqual(["clarify+preflight"]);
    expect(r).toMatchSnapshot();
  });

  it("PIL failure, inference failure, launch card start", async () => {
    const s = defaultScript();
    s.pil = "throw";
    s.inferThrows = true;
    const r = await runGolden(s, { answers: ["start", "save_exit"], options: { suppressPreDebateCards: false } });
    expect(r.stats.degraded).toEqual(["spec_synthesis:degraded"]);
    expect(r).toMatchSnapshot();
  });

  it("leader research + EE warnings, cancelled after the debate plan", async () => {
    const s = defaultScript();
    const ac = new AbortController();
    s.researchNeed = true;
    s.experienceMode = "advisory";
    s.eeWarnings = ["w1", "w2"];
    s.abortAfterPlan = ac;
    const r = await runGolden(s, { signal: ac, options: { skipResearch: false } });
    expect(text(r)).toContain("[Experience] 2 past warning(s) loaded");
    expect(r.stats.phases).toEqual(["clarify+preflight", "plan_debate"]);
    expect(r).toMatchSnapshot();
  });

  it("research-need check throws, extra panelist trimmed to the stance count", async () => {
    const s = defaultScript();
    s.researchNeed = "throw";
    s.participants = [...s.participants, { role: "verify", model: "mock-c", position: "" }] as typeof s.participants;
    const r = await runGolden(s, { options: { skipResearch: false, suppressPostDebate: true } });
    expect(r.calls.find((c) => c.startsWith("runDebate:"))).toContain(
      '"participants":["mock-a/Analyst","mock-b/Critic"]',
    );
    expect(r).toMatchSnapshot();
  });

  it("external topic skips the research-need call", async () => {
    const r = await runGolden(defaultScript(), {
      options: { skipResearch: false, externalTopic: true, suppressPostDebate: true },
    });
    expect(r.calls).not.toContain("evaluateResearchNeed");
    expect(r).toMatchSnapshot();
  });

  it("plan author separation marks criticIsAuthor on the record", async () => {
    const r = await runGolden(defaultScript(), {
      options: { planAuthorModelId: "mock-b", suppressPostDebate: true },
    });
    expect(r.calls.find((c) => c.startsWith("runDebate:"))).toContain(
      '"participants":["mock-b/Analyst","mock-a/Critic"]',
    );
    expect(r).toMatchSnapshot();
  });

  it("launch card edit → corrected topic reaches the debate, synthesis and record", async () => {
    const r = await runGolden(defaultScript(), {
      answers: ["edit_topic_outcome", "Pick between gRPC and REST", "Latency budget met", "start", "save_exit"],
      options: { suppressPreDebateCards: false },
    });
    expect(text(r)).toContain("Topic/outcome updated");
    expect(r.calls.find((c) => c.startsWith("runDebate:"))).toContain('"topic":"Pick between gRPC and REST"');
    expect(r.writes.find((w) => w.startsWith("onCouncilRecord:"))).toContain('"topic":"Pick between gRPC and REST"');
    expect(r).toMatchSnapshot();
  });

  it("launch card cheap run + intent lock", async () => {
    const r = await runGolden(defaultScript(), {
      answers: ["cheap", "save_exit"],
      options: { suppressPreDebateCards: false },
    });
    expect(text(r)).toContain("Cheap run:");
    expect(r).toMatchSnapshot();
  });

  it("launch card intent pick locks the intent", async () => {
    const onIntentLocked = vi.fn();
    const r = await runGolden(defaultScript(), {
      answers: ["decision", "save_exit"],
      options: { suppressPreDebateCards: false, onIntentLocked },
    });
    expect(onIntentLocked).toHaveBeenCalledWith("decision");
    expect(r).toMatchSnapshot();
  });

  it("launch card refine → Council not started", async () => {
    const r = await runGolden(defaultScript(), { answers: ["refine"], options: { suppressPreDebateCards: false } });
    expect(text(r)).toContain("Council not started");
    expect(r).toMatchSnapshot();
  });

  it("launch card cancel", async () => {
    const r = await runGolden(defaultScript(), { answers: ["cancel"], options: { suppressPreDebateCards: false } });
    expect(text(r)).toContain("Council cancelled before the debate started");
    expect(r).toMatchSnapshot();
  });
});

describe("G2 — debate", () => {
  it("no panelist opened → Council aborted", async () => {
    const s = defaultScript();
    s.debateState = (spec) => ({
      spec,
      exchangeLogs: new Map(),
      runningSummary: "",
      roundCount: 0,
      active: [],
      openingFailures: [
        { model: "mock-a", role: "analyst", error: "golden: provider closed the stream" },
        { model: "mock-b", role: "critic", error: "golden: provider closed the stream" },
      ],
    });
    const r = await runGolden(s);
    expect(text(r)).toContain("Council aborted — no panelist produced an opening statement.");
    expect(r.stats.bailReason).toContain("no-openings");
    expect(r).toMatchSnapshot();
  });

  it("escalation outcome reaches stats; debate transcript keeps only real lines", async () => {
    const s = defaultScript();
    s.debateState = (spec, participants) => ({
      ...defaultScript().debateState(spec, participants),
      escalation: { action: "accept", auto: true },
    });
    const r = await runGolden(s, { options: { suppressPostDebate: true } });
    expect(r.stats.escalation).toEqual({ action: "accept", auto: true });
    const transcript = r.writes.find((w) => w.includes("[Debate Transcript]"));
    expect(transcript).toContain("Analyst: gRPC wins on latency");
    expect(transcript).not.toContain("debate failed");
    expect(r).toMatchSnapshot();
  });

  it("cancelled during the debate → skips synthesis", async () => {
    const s = defaultScript();
    const ac = new AbortController();
    s.abortAfterDebate = ac;
    const r = await runGolden(s, { signal: ac });
    expect(text(r)).toContain("Council cancelled by user — skipping synthesis.");
    expect(r).toMatchSnapshot();
  });

  it("sessionless council logs without a session and skips post-debate", async () => {
    const r = await runGolden(defaultScript(), { sessionId: null });
    expect(r.postDebateActions).toEqual([]);
    expect(r).toMatchSnapshot();
  });
});

describe("G3 — synthesis", () => {
  it("contract council synthesis failure → error chunk + empty-synthesis bail", async () => {
    const s = defaultScript();
    s.synthesis = [
      { outcome: null, plan: null, synthesisText: "", synthesisFailReason: "leader returned no JSON object" },
    ];
    const r = await runGolden(s, {
      options: { synthesisOutputContract: "Return JSON", languagePolicy: "fixed", outputLanguage: "English" },
    });
    expect(text(r)).toContain("Council synthesis failed: leader returned no JSON object");
    expect(r.stats.bailReason).toContain("empty-synthesis");
    expect(r).toMatchSnapshot();
  });

  it("cancelled during synthesis", async () => {
    const s = defaultScript();
    const ac = new AbortController();
    s.abortAfterSynthesis = ac;
    const r = await runGolden(s, { signal: ac });
    expect(r.stats.bailReason).toContain("Council cancelled during synthesis.");
    expect(r).toMatchSnapshot();
  });

  it("degraded + recovered leader steps are reported where the verdict is read", async () => {
    const s = defaultScript();
    s.debateDegraded = [
      { phase: "round_eval", reason: "leader timed out", severity: "degraded" },
      { phase: "summary", reason: "stand-in model", severity: "recovered" },
    ];
    const r = await runGolden(s, { options: { suppressPostDebate: true } });
    expect(text(r)).toContain("leader control step(s) fell back to defaults");
    expect(text(r)).toContain("a leader step failed and was covered");
    expect(r).toMatchSnapshot();
  });

  it("partial panel → Decision Quality note appended to the synthesis", async () => {
    const s = defaultScript();
    s.debateState = (spec, participants) => ({
      ...defaultScript().debateState(spec, participants),
      active: [{ ...participants[0]!, position: "only one" }],
    });
    const r = await runGolden(s, { options: { suppressPostDebate: true } });
    expect(r.ret).toContain("## Decision Quality");
    expect(r).toMatchSnapshot();
  });

  it("good synthesis is the return value", async () => {
    const r = await runGolden(defaultScript(), { options: { suppressPostDebate: true } });
    expect(r.ret).toBe(GOOD_SYNTHESIS.synthesisText);
    expect(r).toMatchSnapshot();
  });
});
