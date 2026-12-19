/**
 * runProductLoop goldens — routing, hot path, Mode C, start (council handoff,
 * backlog + plan build), the legacy sprint drain, status/review, abort/ship and
 * resume. Records are built by product-loop-golden.ts and must stay
 * byte-identical across the split of product-loop/index.ts.
 *
 * Every scenario that reaches sprints runs the legacy drain (MUONROI_PHASE_MODE=0);
 * the phase-orchestrated path has its own file (product-loop-golden-phase.test.ts).
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultScript, type GoldenRecord, newDirs, runGolden, seedRun } from "./product-loop-golden.js";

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

const LEGACY = { MUONROI_PHASE_MODE: "0" };
const text = (r: GoldenRecord) => r.chunks.join("\n");

describe("routing", () => {
  it("verify recipe present → Mode C (auto-detect)", async () => {
    const r = await runGolden(defaultScript(), {
      mode: undefined,
      complexity: "medium",
      detectVerifyRecipe: async () => ({ commands: ["npm test"] }),
    });
    expect(text(r)).toContain("Mode C: single-task maintenance flow");
    expect(r).toMatchSnapshot();
  });

  it("recipe detection throws → falls through; existing repo + medium → hot path", async () => {
    const s = defaultScript();
    s.existingProject = "existing";
    const r = await runGolden(s, {
      mode: undefined,
      complexity: "medium",
      detectVerifyRecipe: async () => {
        throw new Error("recipe probe failed");
      },
    });
    expect(text(r)).toContain("hot-path: complexity=low");
    expect(r).toMatchSnapshot();
  });

  it("sufficiency gaps on a greenfield folder force the council path", async () => {
    const s = defaultScript();
    s.driver = { result: { runId: "x", stage: "halted", success: false, reason: "user_cancelled" } };
    const r = await runGolden(s, { complexity: "medium", sufficiencyMissing: ["scope"] }, newDirs(), LEGACY);
    expect(r.events[0]).toMatchObject({ kind: "route-decision", forceCouncil: true });
    expect(r).toMatchSnapshot();
  });

  it("existing-project probe throws → not bypassed; underspecified standard task → council", async () => {
    const s = defaultScript();
    s.existingProject = "throw";
    s.driver = { result: { runId: "x", stage: "halted", success: false, reason: "user_cancelled" } };
    const r = await runGolden(s, { complexity: "medium", needsClarification: true }, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });
});

describe("hot path", () => {
  it("shipped: polish notes, flow workspace, EE extract, one sprint", async () => {
    const s = defaultScript();
    s.flowNative = true;
    s.polish = { notes: ["README scaffolded"] };
    s.sprints = [
      { chunks: ["sprint: working"], iter: { stage: "shipped", scoreAfter: 0.97, lastVerifyResult: "PASS" } },
    ];
    const r = await runGolden(s, { complexity: "low" });
    expect(text(r)).toContain("**Delivery polish:**");
    expect(r).toMatchSnapshot();
  });

  it("halt chunk → halted with the chunk's reason", async () => {
    const s = defaultScript();
    s.sprints = [{ chunks: ["sprint: preflight"], halt: "zero_coverage" }];
    const r = await runGolden(s, { complexity: "low" });
    expect(r.result).toMatchObject({ stage: "halted", reason: "zero_coverage" });
    expect(r).toMatchSnapshot();
  });

  it("sprint throws → halted, verdict written", async () => {
    const s = defaultScript();
    s.sprints = [{ throws: "impl exploded" }];
    const r = await runGolden(s, { complexity: "low" });
    expect(text(r)).toContain("Sprint 1 halted: impl exploded");
    expect(r).toMatchSnapshot();
  });

  it("sprint not shipped → halted with the verify result", async () => {
    const s = defaultScript();
    s.sprints = [{ iter: { stage: "verified", lastVerifyResult: "FAIL" } }];
    const r = await runGolden(s, { complexity: "low" });
    expect(r.result).toMatchObject({ reason: "FAIL", sprintsRun: 1 });
    expect(r).toMatchSnapshot();
  });

  it("polish throws on a shipped sprint", async () => {
    const s = defaultScript();
    s.polish = { throws: "readme locked" };
    const r = await runGolden(s, { complexity: "low" });
    expect(text(r)).toContain("_Delivery polish skipped: readme locked_");
    expect(r).toMatchSnapshot();
  });

  it("missing idea", async () => {
    const r = await runGolden(defaultScript(), { complexity: "low", idea: "  " });
    expect(r).toMatchSnapshot();
  });
});

describe("Mode C (maintain)", () => {
  it("missing idea", async () => {
    const r = await runGolden(defaultScript(), { mode: "maintain", idea: "" });
    expect(r).toMatchSnapshot();
  });

  it("missing bridges", async () => {
    const r = await runGolden(defaultScript(), { mode: "maintain", detectVerifyRecipe: undefined });
    expect(text(r)).toContain("Mode C requires cwd, processMessageFn, and detectVerifyRecipe bridges");
    expect(r).toMatchSnapshot();
  });

  it("task halts", async () => {
    const s = defaultScript();
    s.maintain = { status: "failed", failureReason: "verify red" };
    const r = await runGolden(s, { mode: "maintain", idea: "fix the crash in parser\nmore detail" });
    expect(text(r)).toContain("Mode C halted at status=failed: verify red");
    expect(r).toMatchSnapshot();
  });

  it("PR build throws", async () => {
    const s = defaultScript();
    s.maintain = { status: "done", buildPrThrows: "diff empty" };
    const r = await runGolden(s, { mode: "maintain", idea: "refactor the router" });
    expect(r.result).toMatchObject({ reason: "pr_build_failed: diff empty" });
    expect(r).toMatchSnapshot();
  });

  it("PR ready, pr.md written, gh pr created", async () => {
    const r = await runGolden(defaultScript(), {
      mode: "maintain",
      idea: "add docs and a test, no regression, handle null error",
      ghPr: true,
      complexity: undefined,
    });
    expect(text(r)).toContain("## PR ready: Fix the thing");
    expect(text(r)).toContain("PR created: https://example.invalid/pr/1");
    expect(r).toMatchSnapshot();
  });

  it("gh pr create fails", async () => {
    const s = defaultScript();
    s.maintain = { status: "done", gh: { ok: false, reason: "gh not installed" } };
    const r = await runGolden(s, { mode: "maintain", idea: "bump deps", ghPr: true });
    expect(text(r)).toContain("gh pr create skipped/failed: gh not installed");
    expect(r).toMatchSnapshot();
  });
});

describe("start (council handoff + backlog/plan build)", () => {
  it("missing idea", async () => {
    const r = await runGolden(defaultScript(), { idea: "" });
    expect(r).toMatchSnapshot();
  });

  it("driver throws a circuit-breaker halt", async () => {
    const s = defaultScript();
    s.flowNative = true;
    s.driver = { chunks: ["driver: research"], throws: "Halted by circuit breaker: CB-1 projection" };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r.result).toMatchObject({ stage: "error", reason: "Halted by circuit breaker: CB-1 projection" });
    expect(r).toMatchSnapshot();
  });

  it("driver throws a plain error", async () => {
    const s = defaultScript();
    s.driver = { throws: "scoping parse failed" };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });

  it("driver bails with stage=error → error chunk", async () => {
    const s = defaultScript();
    s.driver = {
      result: { runId: "x", stage: "error", success: false, reason: "failed_to_synthesize_spec", detail: "truncated" },
    };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(text(r)).toContain("stopped before sprints: truncated");
    expect(r).toMatchSnapshot();
  });

  it("driver bails with stage=halted → content chunk", async () => {
    const s = defaultScript();
    s.driver = { result: { runId: "x", stage: "halted", success: false, reason: "user_cancelled" } };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });

  it("backlog build fails → synthetic plan sized by --max-sprints", async () => {
    const s = defaultScript();
    s.backlog = { buildThrows: "backlog llm down" };
    const r = await runGolden(s, { flags: { doneThreshold: 0.9, maxSprints: 3 } }, newDirs(), LEGACY);
    expect(text(r)).toContain("Committed: 3 sprints planned.");
    expect(r).toMatchSnapshot();
  });

  it("sprint plan fails → synthetic single-sprint plan; project context feeds the backlog", async () => {
    const s = defaultScript();
    s.plan = { planThrows: "planner down" };
    s.projectContext = { runId: "x", answers: {}, summary: "ctx" };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(text(r)).toContain("Committed: 1 sprint planned.");
    expect(r).toMatchSnapshot();
  });

  it("existing backlog + plan are reused (idempotent)", async () => {
    const s = defaultScript();
    s.backlog = { existing: true };
    s.plan = { existing: true, sprints: 4 };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(text(r)).toContain("Committed: 4 sprints planned.");
    expect(r).toMatchSnapshot();
  });

  it("built plan; setting sprint 1 active fails (non-fatal)", async () => {
    const s = defaultScript();
    s.plan = { sprints: 2, activeThrows: true };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });

  it("roadmap carries a parsable Product Specification", async () => {
    const s = defaultScript();
    s.driver = {
      result: { runId: "x", stage: "approved", success: true },
      roadmapSpec: `Spec:\n${JSON.stringify({ idea: "spec idea from roadmap", mvp: ["login", "export"], stack: "bun" })}`,
    };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });

  it("roadmap Product Specification is not JSON → stub spec", async () => {
    const s = defaultScript();
    s.driver = { result: { runId: "x", stage: "approved", success: true }, roadmapSpec: "{ not json }" };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });
});

describe("legacy sprint drain", () => {
  it("fail → fail(nextFocus) → shipped: carry-over, auto-report attempt, polish, EE", async () => {
    const s = defaultScript();
    s.polish = { notes: ["delivery notes written"] };
    s.sprints = [
      { chunks: ["s1 chunk"], iter: { criteriaMet: 1, scoreAfter: 0.4, lastVerifyResult: "FAIL" } },
      { iter: { criteriaMet: 2, scoreAfter: 0.6, lastVerifyResult: "PASS", nextFocus: "finish AC-2" } },
      { iter: { stage: "shipped", criteriaMet: 3, scoreAfter: 0.95, lastVerifyResult: "PASS" } },
    ];
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r.result).toMatchObject({ stage: "approved", sprintsRun: 3 });
    expect(r).toMatchSnapshot();
  });

  it("halt chunk mid-drain", async () => {
    const s = defaultScript();
    s.sprints = [{ iter: { criteriaMet: 1 } }, { chunks: ["s2"], halt: "no_test_commands" }];
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r.result).toMatchObject({ reason: "no_test_commands", sprintsRun: 2 });
    expect(r).toMatchSnapshot();
  });

  it("sprint throws a circuit-breaker halt", async () => {
    const s = defaultScript();
    s.sprints = [{ throws: "Halted by circuit breaker: CB-2 oscillation" }];
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });

  it("no progress for two sprints → no_progress", async () => {
    const s = defaultScript();
    s.sprints = [
      { iter: { criteriaMet: 2, scoreAfter: 0.5 } },
      { iter: { criteriaMet: 2, scoreAfter: 0.5, lastVerifyResult: "PASS" } },
      { iter: { criteriaMet: 1, scoreAfter: 0.3 } },
    ];
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r.result).toMatchObject({ reason: "no_progress", sprintsRun: 3 });
    expect(r).toMatchSnapshot();
  });

  it("--max-sprints reached", async () => {
    const s = defaultScript();
    s.sprints = [{ iter: { criteriaMet: 1 } }, { iter: { criteriaMet: 2 } }];
    const r = await runGolden(s, { flags: { doneThreshold: 0.9, maxSprints: 2 } }, newDirs(), LEGACY);
    expect(r.result).toMatchObject({ reason: "max_sprints_reached", sprintsRun: 2 });
    expect(r).toMatchSnapshot();
  });

  it("shipped, polish throws", async () => {
    const s = defaultScript();
    s.polish = { throws: "pkg.json readonly" };
    const r = await runGolden(s, {}, newDirs(), LEGACY);
    expect(r).toMatchSnapshot();
  });
});

describe("status / review", () => {
  it("status: no runs", async () => {
    const r = await runGolden(defaultScript(), { subcommand: "status" });
    expect(r).toMatchSnapshot();
  });

  it("status: runs dir unreadable", async () => {
    const dirs = newDirs();
    await fs.writeFile(join(dirs.flowDir, "runs"), "not a dir", "utf8");
    const r = await runGolden(defaultScript(), { subcommand: "status" }, dirs);
    expect(r.result).toMatchObject({ reason: "runs_dir_unreadable" });
    expect(r).toMatchSnapshot();
  });

  it("status: list with an unreadable run and an unusable Active Run holder", async () => {
    const dirs = newDirs();
    await seedRun(dirs.flowDir, {
      idea: "first idea",
      iterations: [{ sprintN: 1 }],
      digest: { stage: "sprint-1", nextAction: "continue" },
    });
    const broken = await seedRun(dirs.flowDir, { noIdea: true });
    const { setActiveRunId } = await import("../../flow/run-manager.js");
    await setActiveRunId(dirs.flowDir, broken);
    const r = await runGolden(defaultScript(), { subcommand: "status" }, dirs);
    expect(text(r)).toContain("Note: this project's Active Run is");
    expect(r).toMatchSnapshot();
  });

  it("status <runId>: detail with digest, outcomes and phase spend", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, {
      idea: "detailed idea",
      done: true,
      iterations: [{ sprintN: 1 }, { sprintN: 2, lastVerifyResult: "PASS" }],
      digest: { stage: "sprint-2", nextAction: "ship it", sprintN: 2, score: 0.83, verify: "PASS" },
      outcomes: [
        {
          sprintN: 1,
          pass: false,
          score: 0.4,
          verify: "FAIL",
          failedCondition: "engineering_floor",
          reason: "zero_coverage",
        },
        { sprintN: 2, pass: true, score: 0.9, verify: "PASS" },
      ],
    });
    const r = await runGolden(defaultScript(), { subcommand: "status", runId: id }, dirs);
    expect(text(r)).toContain("Resume Digest:");
    expect(r).toMatchSnapshot();
  });

  it("status <runId>: not found, alternatives named", async () => {
    const dirs = newDirs();
    await seedRun(dirs.flowDir, { idea: "resumable one" });
    const r = await runGolden(defaultScript(), { subcommand: "status", runId: "nope123" }, dirs);
    expect(r).toMatchSnapshot();
  });

  it("status <runId>: run exists but manifest has no idea", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, { noIdea: true });
    const r = await runGolden(defaultScript(), { subcommand: "status", runId: id }, dirs);
    expect(r.result).toMatchObject({ reason: "manifest_missing" });
    expect(r).toMatchSnapshot();
  });

  it("review: latest run with digest, scores and transcript", async () => {
    const dirs = newDirs();
    await seedRun(dirs.flowDir, { idea: "older", createdAt: "2026-01-01T00:00:00.000Z" });
    await seedRun(dirs.flowDir, {
      idea: "newer",
      createdAt: "2026-02-01T00:00:00.000Z",
      digest: { stage: "sprint-1", nextAction: "fix verify" },
      outcomes: [{ sprintN: 1, pass: false, score: 0.3, verify: "FAIL", failedCondition: "verify", reason: "red" }],
    });
    await seedRun(dirs.flowDir, { noIdea: true });
    const s = defaultScript();
    s.transcript = "## Manifest\nIdea: newer";
    const r = await runGolden(s, { subcommand: "review" }, dirs);
    expect(text(r)).toContain("# Review — run");
    expect(r).toMatchSnapshot();
  });

  it("review: no runs dir", async () => {
    const r = await runGolden(defaultScript(), { subcommand: "review" });
    expect(r).toMatchSnapshot();
  });

  it("review: every run unreadable", async () => {
    const dirs = newDirs();
    await seedRun(dirs.flowDir, { noIdea: true });
    const r = await runGolden(defaultScript(), { subcommand: "review" }, dirs);
    expect(text(r)).toContain("No reviewable run");
    expect(r).toMatchSnapshot();
  });

  it("review <runId>: not found vs unreadable", async () => {
    const dirs = newDirs();
    const broken = await seedRun(dirs.flowDir, { noIdea: true });
    const a = await runGolden(defaultScript(), { subcommand: "review", runId: "missing-run" }, dirs);
    const b = await runGolden(defaultScript(), { subcommand: "review", runId: broken }, dirs);
    expect(a.chunks[0]).toContain("Run not found: missing-run");
    expect({ a, b }).toMatchSnapshot();
  });
});

describe("abort / ship", () => {
  it("abort: bare with nothing incomplete", async () => {
    const r = await runGolden(defaultScript(), { subcommand: "abort" });
    expect(r).toMatchSnapshot();
  });

  it("abort: bare picks the newest incomplete run (cwd falls back to process.cwd)", async () => {
    const dirs = newDirs();
    await seedRun(dirs.flowDir, { idea: "old", createdAt: "2026-01-01T00:00:00.000Z" });
    await seedRun(dirs.flowDir, { idea: "new", createdAt: "2026-03-01T00:00:00.000Z" });
    await seedRun(dirs.flowDir, { idea: "finished", done: true, createdAt: "2026-04-01T00:00:00.000Z" });
    await seedRun(dirs.flowDir, { idea: "killed", aborted: true, createdAt: "2026-05-01T00:00:00.000Z" });
    const r = await runGolden(defaultScript(), { subcommand: "abort", cwd: undefined }, dirs);
    expect(r.calls).toContain("extractRunToEE cwd=<PROCESS_CWD>");
    expect(r).toMatchSnapshot();
  });

  it("abort: run not found / manifest without idea", async () => {
    const dirs = newDirs();
    const broken = await seedRun(dirs.flowDir, { noIdea: true });
    const a = await runGolden(defaultScript(), { subcommand: "abort", runId: "ghost" }, dirs);
    const b = await runGolden(defaultScript(), { subcommand: "abort", runId: broken }, dirs);
    expect({ a, b }).toMatchSnapshot();
  });

  it("ship: missing runId / not found / no iterations / last verify FAIL", async () => {
    const dirs = newDirs();
    const empty = await seedRun(dirs.flowDir, { idea: "no iters" });
    const red = await seedRun(dirs.flowDir, { idea: "red", iterations: [{ sprintN: 1, lastVerifyResult: "FAIL" }] });
    const out = {
      missing: await runGolden(defaultScript(), { subcommand: "ship" }, dirs),
      notFound: await runGolden(defaultScript(), { subcommand: "ship", runId: "ghost" }, dirs),
      noIters: await runGolden(defaultScript(), { subcommand: "ship", runId: empty }, dirs),
      red: await runGolden(defaultScript(), { subcommand: "ship", runId: red }, dirs),
    };
    expect(out.red.chunks[0]).toContain("last verify=FAIL");
    expect(out).toMatchSnapshot();
  });

  it("ship: rejected by the user, then approved", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, {
      idea: "green",
      iterations: [{ sprintN: 1, lastVerifyResult: "PASS", scoreAfter: 0.91 }],
    });
    const rejected = defaultScript();
    rejected.preflight = false;
    const out = {
      rejected: await runGolden(rejected, { subcommand: "ship", runId: id }, dirs),
      approved: await runGolden(defaultScript(), { subcommand: "ship", runId: id }, dirs),
    };
    expect(out.approved.result).toMatchObject({ stage: "approved", reason: "shipped" });
    expect(out).toMatchSnapshot();
  });
});

describe("resume", () => {
  it("bare with nothing incomplete", async () => {
    const r = await runGolden(defaultScript(), { subcommand: "resume" });
    expect(r).toMatchSnapshot();
  });

  it("bare picks the newest run: digest, crashed sprint, legacy drain from history", async () => {
    const dirs = newDirs();
    await seedRun(dirs.flowDir, {
      idea: "resume me",
      iterations: [
        { sprintN: 1, lastVerifyResult: "FAIL" },
        { sprintN: 2, lastVerifyResult: "UNKNOWN" },
      ],
      digest: { stage: "sprint-2", nextAction: "rerun verify", sprintN: 2 },
    });
    const r = await runGolden(defaultScript(), { subcommand: "resume" }, dirs, LEGACY);
    expect(text(r)).toContain("Detected crashed sprint 2; restarting fresh.");
    expect(r).toMatchSnapshot();
  });

  it("run not found / manifest missing / aborted", async () => {
    const dirs = newDirs();
    const broken = await seedRun(dirs.flowDir, { noIdea: true });
    const killed = await seedRun(dirs.flowDir, { idea: "killed", aborted: true });
    await seedRun(dirs.flowDir, { idea: "the good one" });
    const out = {
      notFound: await runGolden(defaultScript(), { subcommand: "resume", runId: "ghost" }, dirs),
      broken: await runGolden(defaultScript(), { subcommand: "resume", runId: broken }, dirs),
      aborted: await runGolden(defaultScript(), { subcommand: "resume", runId: killed }, dirs),
    };
    expect(out.aborted.chunks[0]).toContain("was aborted; cannot resume");
    expect(out).toMatchSnapshot();
  });

  it("interrupted debate: driver throws", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, { idea: "debating" });
    const s = defaultScript();
    s.checkpoint = { roundCount: 1 };
    s.driver = { throws: "debate restore failed" };
    const r = await runGolden(s, { subcommand: "resume", runId: id }, dirs, LEGACY);
    expect(r.result).toMatchObject({ stage: "error", reason: "debate restore failed" });
    expect(r).toMatchSnapshot();
  });

  it("interrupted debate: driver bails", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, { idea: "debating" });
    const s = defaultScript();
    s.checkpoint = { roundCount: 2 };
    s.driver = { result: { runId: "x", stage: "halted", success: false, reason: "user_cancelled" } };
    const r = await runGolden(s, { subcommand: "resume", runId: id }, dirs, LEGACY);
    expect(r).toMatchSnapshot();
  });

  it("interrupted debate: approved → plan build fails (swallowed) → sprints", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, { idea: "debating" });
    const s = defaultScript();
    s.checkpoint = { roundCount: 0 };
    s.backlog = { buildThrows: "backlog down on resume" };
    const r = await runGolden(s, { subcommand: "resume", runId: id }, dirs, LEGACY);
    expect(text(r)).toContain("Committed: 1 sprint planned.");
    expect(r).toMatchSnapshot();
  });

  it("undebated criteria gate halts the resume", async () => {
    const dirs = newDirs();
    const id = await seedRun(dirs.flowDir, { idea: "gated" });
    const s = defaultScript();
    s.undebatedProceed = false;
    const r = await runGolden(s, { subcommand: "resume", runId: id }, dirs, LEGACY);
    expect(r.result).toMatchObject({ reason: "undebated_criteria" });
    expect(r).toMatchSnapshot();
  });
});
