/**
 * Golden records for runDebate's main flow (src/council/debate.ts): research,
 * stance recall, openings, multi-round exchanges with inter-round summaries,
 * leader directive + steering, mid-debate research with tool traces, per-round
 * checkpoints, the closing verdict, resume from a checkpoint, grounding-verify,
 * per-round item focus, and the openings-only early return.
 *
 * Each test pins the whole observable run (debate-golden.ts): normalized
 * chunks, the returned DebateState, every LLM call with a hash of its prompt,
 * and the storage writes. The phase-2 module split must leave them identical.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pushCouncilSteer } from "../../state/council-steer.js";
import { buildDebateCheckpoint } from "../debate-checkpoint.js";
import { degradedSink, evalReply, makeConfig, makeSpec, runDebateGolden, scriptedLlm } from "./debate-golden.js";

vi.mock("../../models/registry.js", async (orig) =>
  (await import("./debate-golden-mocks.js")).mockRegistry(await orig()),
);
vi.mock("../../mcp/mcp-keychain.js", () => ({ hasTavilyKey: async () => false }));
vi.mock("../debate-checkpoint.js", async (orig) =>
  (await import("./debate-golden-mocks.js")).mockCheckpoint(await orig()),
);
vi.mock("../interaction-sink.js", async (orig) =>
  (await import("./debate-golden-mocks.js")).mockInteractionSink(await orig()),
);
vi.mock("../spend-log.js", async (orig) => (await import("./debate-golden-mocks.js")).mockSpendLog(await orig()));
vi.mock("../debate-transcript.js", async (orig) =>
  (await import("./debate-golden-mocks.js")).mockTranscript(await orig()),
);

const CRITERIA = ["Invalidation is write-through", "Stale reads are bounded"];
const ENV_KEYS = [
  "MUONROI_LEADER_CONDUCTOR",
  "MUONROI_COUNCIL_ESCALATE",
  "MUONROI_COUNCIL_AUTO_REMEDY",
  "MUONROI_COUNCIL_COVERAGE_EXTEND",
  "MUONROI_COUNCIL_GROUNDING_VERIFY",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

let cwd: string;
beforeAll(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  cwd = mkdtempSync(join(tmpdir(), "debate-golden-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "cache.ts"), Array.from({ length: 40 }, (_, i) => `// ${i + 1}`).join("\n"));
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe("runDebate golden — main flow", () => {
  it("research, stance recall, three rounds with summaries, mid-research, steering, checkpoints, closing verdict", async () => {
    const runId = "golden-flow-1";
    const llm = scriptedLlm({
      usage: true,
      turnTraces: true,
      research: (_m, topic, trace) => {
        trace(`[research] grep for ${topic.slice(0, 20)}`);
        return `Findings: ${topic.slice(0, 30)}`;
      },
      onEval: (n) => {
        if (n === 1) pushCouncilSteer(runId, "Weigh the TTL option too.");
      },
      evals: [
        evalReply({
          criteria: CRITERIA,
          met: [true, false],
          shouldContinue: true,
          needsResearch: true,
          researchQuery: "How do peers bound stale reads?",
          nextRoundFocus: "Bound the stale reads",
        }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: false, reason: "positions settled" }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId,
        plannedRounds: 3,
        kind: "exploration",
        researchSkipOverride: false,
        leaderNeedsResearch: true,
        checkpointDir: "/cp/flow-1",
        stanceRecall: async () => new Map([["architect", "Past run: write-through won."]]),
        onDegraded: degradedSink(),
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("resumes from a checkpoint: skips research + openings, restores the loop state", async () => {
    const spec = makeSpec(CRITERIA);
    const config = makeConfig({ runId: "golden-resume", plannedRounds: 2, checkpointDir: "/cp/resume" });
    const resumeCheckpoint = buildDebateCheckpoint({
      problemStatement: spec.problemStatement,
      roundCount: 1,
      maxRounds: 3,
      exchangeLogs: new Map([["architect<>verify", ["[Architect]: earlier turn", "[Skeptic]: earlier reply"]]]),
      runningSummary: "Prior summary of round 1.",
      researchFindings: "Prior findings.",
      active: [
        { role: "architect", model: "m1", position: "restored A", stance: { name: "Architect", lens: "design" } },
        { role: "verify", model: "m2", position: "restored B", stance: { name: "Skeptic", lens: "risk" } },
      ] as never,
      archive: [],
      lastCriteriaMet: [true, false],
      bestCriteriaMetCount: 1,
      roundsSinceProgress: 1,
      nextTopic: "Topic carried from round 1",
      savedAt: "2026-12-20T00:00:00.000Z",
    });
    const llm = scriptedLlm({
      evals: [
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, true], shouldContinue: false }),
      ],
    });
    const run = await runDebateGolden(spec, { ...config, resumeCheckpoint } as never, llm);
    expect(run).toMatchSnapshot();
  });

  it("grounding-verify before the final evaluation, isolated cost accumulation failure logged, research override note", async () => {
    const stats = { cost: 0, calls: 0 } as Record<string, unknown>;
    const runIsolatedTask = async (request: { description: string }) => ({
      success: true,
      output:
        "## Grounding Check\n- write-through confirmed [CONFIRMED via src/cache.ts:12]\n" +
        "- fake [CONFIRMED via src/missing.ts:3]\n- web row [CONFIRMED via https://example.invalid/a]",
      usage: {
        modelId: "m2",
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 0,
        description: request.description,
      },
    });
    const llm = scriptedLlm({
      councilStats: stats,
      evals: [evalReply({ criteria: CRITERIA, met: [true, true], shouldContinue: false })],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({ runId: "golden-gv", plannedRounds: 1, cwd, runIsolatedTask: runIsolatedTask as never }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("per-round item focus: drops an empty item, truncates past the ceiling, extends past the items", async () => {
    const llm = scriptedLlm({
      evals: [
        evalReply({ criteria: CRITERIA, met: [false, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, true], shouldContinue: false }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId: "golden-focus",
        kind: "decision",
        perRoundFocus: [
          { id: "item-1", text: "Write path" },
          { id: "item-empty", text: "   " },
          { id: "item-2", text: "Read path" },
          { id: "item-3", text: "Eviction" },
          { id: "item-4", text: "Metrics" },
        ],
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("openings-only: a single opening returns early with a deterministic summary", async () => {
    const config = makeConfig({ runId: "golden-one" });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      { ...config, participants: config.participants.slice(0, 1) } as never,
      scriptedLlm(),
    );
    expect(run).toMatchSnapshot();
  });
});
