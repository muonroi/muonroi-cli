/**
 * Golden records for every way runDebate's round loop ends or changes its own
 * budget (src/council/debate.ts): user cancel, user "converge now", the pair
 * drop + provider-stress circuit breaker, the cost budget, the three
 * escalation sites (extend / rescope / auto-accept), evaluation fallbacks and
 * the evidence-bundle fallback, leader + auto-remedy extensions, the coverage
 * extension, lock-phrase convergence, and the closing-summary fallback.
 *
 * Each test pins the whole observable run (debate-golden.ts). The escalation
 * goldens are the guard for the values escalateStop writes (maxRounds,
 * nextTopic, roundsSinceProgress) — a moved line that reads a stale copy of
 * one of them changes the round records or the call list below.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { requestCouncilConverge } from "../../state/council-steer.js";
import {
  degradedSink,
  evalReply,
  golden,
  makeConfig,
  makeSpec,
  runDebateGolden,
  scriptedBudget,
  scriptedLlm,
  scriptedResponder,
} from "./debate-golden.js";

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
beforeAll(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("runDebate golden — loop exits", () => {
  it("user cancel before round 1: no rounds, deterministic summary", async () => {
    const ac = new AbortController();
    ac.abort();
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({ runId: "golden-cancel", signal: ac.signal, checkpointDir: "/cp/cancel" }),
      scriptedLlm(),
    );
    expect(run).toMatchSnapshot();
  });

  it("user asks to converge during round 1: round 2 never starts", async () => {
    const runId = "golden-converge";
    const llm = scriptedLlm({
      onEval: (n) => {
        if (n === 1) requestCouncilConverge(runId);
      },
      evals: [evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true })],
    });
    const run = await runDebateGolden(makeSpec(CRITERIA), makeConfig({ runId, plannedRounds: 3 }), llm);
    expect(run).toMatchSnapshot();
  });

  it("provider stress: empty turns trip the tool breaker, drop the pair and abort after two bad rounds", async () => {
    const llm = scriptedLlm({
      turn: () => "",
      evals: [evalReply({ criteria: CRITERIA, met: [false, false], shouldContinue: true })],
    });
    const config = makeConfig({ runId: "golden-stress", plannedRounds: 3 });
    const participants = config.participants.map((p, i) => ({ ...p, model: `fast-${i + 1}` }));
    const run = await runDebateGolden(makeSpec(CRITERIA), { ...config, participants } as never, llm);
    expect(run).toMatchSnapshot();
  });

  it("lock-phrase convergence from round 2 ends the debate", async () => {
    const llm = scriptedLlm({
      turn: (model, n) =>
        n >= 2 ? `${model}: everything locked, fully aligned, ready to proceed.` : `${model} turn ${n}`,
      evals: [
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, true], shouldContinue: true }),
      ],
    });
    const run = await runDebateGolden(makeSpec(CRITERIA), makeConfig({ runId: "golden-lock", plannedRounds: 3 }), llm);
    expect(run).toMatchSnapshot();
  });
});

describe("runDebate golden — budget and extensions", () => {
  it("cost budget: coverage extension granted, then the extra round is declined and the stop is reported", async () => {
    let spent = false;
    const llm = scriptedLlm({
      onSummary: () => {
        spent = true;
      },
      evals: [
        evalReply({ criteria: CRITERIA, met: [true, false], silent: [false, true], shouldContinue: false }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: false }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({ runId: "golden-budget", plannedRounds: 1, budget: scriptedBudget(() => spent) as never }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("cost budget already spent: every optional step declines", async () => {
    const llm = scriptedLlm({
      evals: [
        evalReply({
          criteria: CRITERIA,
          met: [true, false],
          silent: [false, true],
          shouldContinue: false,
          needsResearch: true,
          researchQuery: "what do peers do?",
        }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId: "golden-budget-spent",
        plannedRounds: 1,
        respondToQuestion: scriptedResponder(["escalate_extend"]) as never,
        budget: scriptedBudget(() => true) as never,
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("leader-requested extension, then auto-remedy extension steering at the open criterion", async () => {
    const llm = scriptedLlm({
      evals: [
        evalReply({ criteria: CRITERIA, met: [false, false], shouldContinue: true, extendRounds: 1 }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, true], shouldContinue: false }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({ runId: "golden-extend", plannedRounds: 1, kind: "exploration" }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("coverage extension: a criterion nobody argued buys exactly one round", async () => {
    const llm = scriptedLlm({
      evals: [
        evalReply({ criteria: CRITERIA, met: [true, false], silent: [false, true], shouldContinue: false }),
        evalReply({ criteria: CRITERIA, met: [true, false], silent: [false, true], shouldContinue: false }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({ runId: "golden-coverage", plannedRounds: 1 }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });
});

describe("runDebate golden — escalation", () => {
  it("site 1 extend: the user's extra rounds run with a generated topic, then the leader stops", async () => {
    const llm = scriptedLlm({
      evals: [
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: false }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: false, reason: "still open" }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId: "golden-esc-extend",
        plannedRounds: 2,
        kind: "exploration",
        respondToQuestion: scriptedResponder(["escalate_extend"]) as never,
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("site 2 rescope: stuck at the last round, the user narrows the scope", async () => {
    const llm = scriptedLlm({
      evals: [
        evalReply({ criteria: CRITERIA, met: [false, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [false, false], shouldContinue: true }),
        evalReply({ criteria: CRITERIA, met: [false, false], shouldContinue: true }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId: "golden-esc-rescope",
        plannedRounds: 3,
        respondToQuestion: scriptedResponder(["escalate_rescope"]) as never,
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("site 1 auto-accept (no card) when autoAcceptEscalation is set", async () => {
    const llm = scriptedLlm({
      evals: [evalReply({ criteria: CRITERIA, met: [true, false], shouldContinue: false })],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId: "golden-esc-auto",
        plannedRounds: 1,
        autoAcceptEscalation: true,
        respondToQuestion: scriptedResponder([]) as never,
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });
});

describe("runDebate golden — evaluation fallbacks", () => {
  it("evaluation unavailable on every model + evidence-bundle failure: site 3 auto-accepts, closing summary fails over", async () => {
    golden.evidenceBundleThrows = "bundle exploded";
    const llm = scriptedLlm({
      usage: true,
      blocked: ["m1"],
      // Primary + one unblocked fallback per round, four rounds: the 8-chunk
      // fallback tail is longer than any shorter slice by round 4.
      evals: Array.from({ length: 8 }, (_, i) => ({ raw: i % 2 === 0 ? "no json here" : "still prose" })),
      summary: () => new Error("summary provider down"),
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({
        runId: "golden-eval-down",
        plannedRounds: 4,
        kind: "exploration",
        autoAcceptEscalation: true,
        respondToQuestion: scriptedResponder([]) as never,
        onDegraded: degradedSink(),
      }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });

  it("evaluation recovers on a fallback model after the primary throws", async () => {
    const llm = scriptedLlm({
      usage: true,
      evals: [
        new Error("Upstream request failed"),
        evalReply({ criteria: CRITERIA, met: [true, true], shouldContinue: false }),
      ],
    });
    const run = await runDebateGolden(
      makeSpec(CRITERIA),
      makeConfig({ runId: "golden-eval-recover", plannedRounds: 1, onDegraded: degradedSink() }),
      llm,
    );
    expect(run).toMatchSnapshot();
  });
});
