/**
 * runProductLoop goldens — the phase-orchestrated sprint path (the default
 * driver): prerequisites fallback, the sprint adapter runPhases receives (halt
 * sentinel, per-phase history, carry-over, sprint count), the customer-verdict
 * awaiter's terminal fallback, phase chunks, and the derived run verdict.
 * Records are built by product-loop-golden.ts and must stay byte-identical
 * across the split of product-loop/index.ts.
 */
import { describe, expect, it, vi } from "vitest";
import type { IterationState } from "../types.js";
import {
  defaultScript,
  type GoldenRecord,
  golden,
  newDirs,
  type PhaseArgs,
  rec,
  runGolden,
  seedRun,
} from "./product-loop-golden.js";

vi.mock("../sprint-runner.js", async (o) => (await import("./product-loop-golden.js")).fakeSprintRunner(await o()));
vi.mock("../sprint-tracking.js", async (o) => (await import("./product-loop-golden.js")).fakeSprintTracking(await o()));
vi.mock("../loop-driver.js", async (o) => (await import("./product-loop-golden.js")).fakeLoopDriver(await o()));
vi.mock("../phase-runner.js", async (o) => (await import("./product-loop-golden.js")).fakePhaseRunner(await o()));
vi.mock("../discovery-persistence.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeDiscoveryPersistence(await o()),
);
vi.mock("../gather.js", async (o) => (await import("./product-loop-golden.js")).fakeGather(await o()));
vi.mock("../backlog-store.js", async (o) => (await import("./product-loop-golden.js")).fakeBacklogStore(await o()));
vi.mock("../sprint-store.js", async (o) => (await import("./product-loop-golden.js")).fakeSprintStore(await o()));
vi.mock("../backlog-builder.js", async (o) => (await import("./product-loop-golden.js")).fakeBacklogBuilder(await o()));
vi.mock("../sprint-planner.js", async (o) => (await import("./product-loop-golden.js")).fakeSprintPlanner(await o()));
vi.mock("../cross-run-memory.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeCrossRunMemory(await o()),
);
vi.mock("../ship-polish.js", async (o) => (await import("./product-loop-golden.js")).fakeShipPolish(await o()));
vi.mock("../discovery-detection.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeDiscoveryDetection(await o()),
);
vi.mock("../cost-preview.js", async (o) => (await import("./product-loop-golden.js")).fakeCostPreview(await o()));
vi.mock("../undebated-criteria-gate.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeUndebatedGate(await o()),
);
vi.mock("../phase-budget.js", async (o) => (await import("./product-loop-golden.js")).fakePhaseBudget(await o()));
vi.mock("../../ee/phase-outcome.js", async (o) =>
  (await import("./product-loop-golden.js")).fakePhaseOutcome(await o()),
);
vi.mock("../../maintain/index.js", async (o) => (await import("./product-loop-golden.js")).fakeMaintain(await o()));
vi.mock("../../chat/factory.js", async (o) => (await import("./product-loop-golden.js")).fakeChatFactory(await o()));
vi.mock("../../chat/channel-manager.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeChannelManager(await o()),
);
vi.mock("../../chat/verdict-resolver.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeVerdictResolver(await o()),
);
vi.mock("../../chat/broadcast-bus.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeBroadcastBus(await o()),
);
vi.mock("../../reporter/auto-fire.js", async (o) => (await import("./product-loop-golden.js")).fakeAutoFire(await o()));
vi.mock("../../state/active-run.js", async (o) => (await import("./product-loop-golden.js")).fakeActiveRun(await o()));
vi.mock("../../council/interaction-sink.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeInteractionSink(await o()),
);
vi.mock("../../council/debate-checkpoint.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeDebateCheckpoint(await o()),
);
vi.mock("../../council/leader.js", async (o) => (await import("./product-loop-golden.js")).fakeLeader(await o()));
vi.mock("../../storage/index.js", async (o) => (await import("./product-loop-golden.js")).fakeStorage(await o()));
vi.mock("../../workflow/flags.js", async (o) => (await import("./product-loop-golden.js")).fakeFlags(await o()));
vi.mock("../../workflow/product-workspace.js", async (o) =>
  (await import("./product-loop-golden.js")).fakeProductWorkspace(await o()),
);

const text = (r: GoldenRecord) => r.chunks.join("\n");
const PROJECT_CONTEXT = { runId: "x", answers: {}, summary: "ctx" };

/** Drain one sprint through the adapter runPhases receives, recording what it returned. */
async function* runSprintVia(
  a: PhaseArgs,
  ctx: Record<string, unknown>,
): AsyncGenerator<unknown, IterationState, unknown> {
  const g = a.sprintRunner(ctx);
  while (true) {
    const step = await g.next();
    if (step.done) {
      const it = step.value as IterationState;
      rec(`phase-sprint-returned ${JSON.stringify(it)}`);
      return it;
    }
    yield step.value;
  }
}

async function outcome(a: PhaseArgs, sprintN: number, pass: boolean, score: number) {
  const { writeSprintOutcome } = await import("../../flow/run-artifacts.js");
  await writeSprintOutcome(String(a.flowDir), String(a.runId), {
    sprintN,
    pass,
    score,
    verify: pass ? "PASS" : "FAIL",
    ...(pass ? {} : { failedCondition: "engineering_floor", reason: "zero_coverage" }),
  } as never);
}

describe("phase-orchestrated path", () => {
  it("no projectContext → falls back to the legacy drain", async () => {
    const r = await runGolden(defaultScript());
    expect(text(r)).toContain("[phase-mode] projectContext or manifest unavailable");
    expect(r).toMatchSnapshot();
  });

  it("two phases: carry-over, per-phase history reset, push chunk, terminal verdict reject, pass", async () => {
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.answers = { "customer-review-verdict": "reject", "customer-review-feedback": "more tests" };
    s.sprints = [
      { chunks: ["p1s1"], iter: { criteriaMet: 1, lastVerifyResult: "FAIL", nextFocus: "cover AC-1" } },
      { iter: { criteriaMet: 2, lastVerifyResult: "PASS" } },
      { iter: { criteriaMet: 3, lastVerifyResult: "PASS", stage: "shipped" } },
    ];
    s.phases = async function* (a) {
      const lead = await a.leader.generate({ system: "sys", prompt: "review p1", maxTokens: 100 });
      rec(`leader-returned ${JSON.stringify(lead)}`);
      yield* runSprintVia(a, { sprintN: 1, phaseId: "p1", phaseScope: { criteria: ["AC-1"], scope: "core" } });
      await outcome(a, 1, false, 0.4);
      yield* runSprintVia(a, { sprintN: 2, phaseId: "p1" });
      await outcome(a, 2, true, 0.7);
      yield { type: "push_notification", content: "phase p1 done" };
      const v = await a.awaitCustomerVerdict({
        flowDir: String(a.flowDir),
        runId: String(a.runId),
        phaseId: "p1",
        sprintN: 2,
        reviewSummary: "p1 review",
      });
      rec(`verdict ${JSON.stringify(v)}`);
      yield* runSprintVia(a, { sprintN: 3, phaseId: "p2" });
      await outcome(a, 3, true, 0.92);
      return { pass: true };
    };
    const r = await runGolden(s);
    expect(r.result).toMatchObject({ stage: "approved", sprintsRun: 3, shipped: true });
    expect(r).toMatchSnapshot();
  });

  it("halt in a phase sprint returns the halted sentinel; phase fails → halted run", async () => {
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.sprints = [{ chunks: ["preflight"], halt: "zero_coverage" }];
    s.phases = async function* (a) {
      yield* runSprintVia(a, { sprintN: 1, phaseId: "p1" });
      return { pass: false, reason: "sprint halted" };
    };
    const r = await runGolden(s);
    expect(r.result).toMatchObject({ stage: "halted", sprintsRun: 1 });
    expect(r).toMatchSnapshot();
  });

  it("B1: the halted sentinel carries the halt chunk's reason (haltChunk.reason)", async () => {
    // The adapter read `(chunk as any).reason`, but a halt chunk is `{ type: "halt", haltChunk }`
    // (sprint-step-preflight.ts), so every phase-mode halt was recorded as "no_recipe".
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.sprints = [{ halt: "zero_coverage" }, { halt: "no_test_commands" }];
    const returned: IterationState[] = [];
    s.phases = async function* (a) {
      returned.push(yield* runSprintVia(a, { sprintN: 1, phaseId: "p1" }));
      returned.push(yield* runSprintVia(a, { sprintN: 2, phaseId: "p1" }));
      return { pass: false, reason: "sprint halted" };
    };
    await runGolden(s);
    expect(returned.map((it) => [it.stage, it.lastVerifyResult])).toEqual([
      ["halted", "zero_coverage"],
      ["halted", "no_test_commands"],
    ]);
  });

  it("terminal verdict: abort, then accept on no answer", async () => {
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.phases = async function* (a) {
      const args = { flowDir: "f", runId: "r", phaseId: "p1", sprintN: 1, reviewSummary: "s" };
      golden.script.answers = { "customer-review-verdict": "x" };
      rec(`verdict ${JSON.stringify(await a.awaitCustomerVerdict(args))}`);
      golden.script.answers = {};
      rec(`verdict ${JSON.stringify(await a.awaitCustomerVerdict(args))}`);
      yield { type: "content", content: "phases done" };
      return { pass: true };
    };
    const r = await runGolden(s);
    expect(r.result).toMatchObject({ stage: "halted", reason: "no_sprint_outcomes" });
    expect(r).toMatchSnapshot();
  });

  it("sprint outcomes unreadable → logged, treated as none → halted", async () => {
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.phases = async function* (a) {
      const { writeFile, mkdir } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      const { sprintsDir } = await import("../../flow/run-artifacts.js");
      const dir = sprintsDir(String(a.flowDir), String(a.runId));
      await mkdir(dirname(dir), { recursive: true });
      await writeFile(dir, "a file where the sprints dir should be", "utf8");
      yield { type: "content", content: "phases done" };
      return { pass: true };
    };
    const r = await runGolden(s);
    expect(r.calls.some((c) => c.includes("readSprintOutcomes failed"))).toBe(true);
    expect(r).toMatchSnapshot();
  });

  it("resume takes the phase path from reconstructed state", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, { idea: "resume into phases", iterations: [{ sprintN: 1 }] });
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.phases = async function* (a) {
      yield* runSprintVia(a, { sprintN: 2, phaseId: "p1" });
      await outcome(a, 2, true, 0.95);
      return { pass: true };
    };
    const r = await runGolden(s, { subcommand: "resume", runId: id }, dirs);
    expect(r.result).toMatchObject({ stage: "approved", sprintsRun: 1 });
    expect(r).toMatchSnapshot();
  });

  it("an impl-stage throw escapes the phase path → threw, sprint still counted", async () => {
    const s = defaultScript();
    s.projectContext = PROJECT_CONTEXT;
    s.sprints = [{ throws: "isolated implementation stage exceeded watchdog" }];
    s.phases = async function* (a) {
      yield* runSprintVia(a, { sprintN: 1, phaseId: "p1" });
      return { pass: true };
    };
    const r = await runGolden(s);
    expect(r.result).toEqual({ threw: "isolated implementation stage exceeded watchdog" });
    expect(r.events.at(-1)).toMatchObject({ kind: "run-finished", outcome: "threw", sprintsRun: 1 });
    expect(r).toMatchSnapshot();
  });
});
