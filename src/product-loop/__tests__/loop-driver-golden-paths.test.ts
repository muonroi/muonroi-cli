/**
 * runLoopDriver goldens — setup (tier policy, C-v2 resume), discover, gather
 * (drain, halt, throw), research (project context, ecosystem bias, stance
 * mapping, web reroute, BB context, debate retry, summary, research artifacts,
 * assumptions, undebated gate), scoping (layout, synthesis + compact retry,
 * bail, spec-layout check, roadmap/hierarchy/tasks, preflight) and approval.
 * Records are built by loop-driver-golden.ts and must stay byte-identical
 * across the split of product-loop/loop-driver.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { defaultScript, type GoldenRecord, type LdScript, runGolden, SPEC_JSON } from "./loop-driver-golden.js";

vi.mock("../../council/leader.js", async (o) => (await import("./loop-driver-golden.js")).fakeLeader(await o()));
vi.mock("../../council/panel-select.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakePanelSelect(await o()),
);
vi.mock("../../utils/settings.js", async (o) => (await import("./loop-driver-golden.js")).fakeSettings(await o()));
vi.mock("../../council/debate-checkpoint.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeCheckpoint(await o()),
);
vi.mock("../gather.js", async (o) => (await import("./loop-driver-golden.js")).fakeGather(await o()));
vi.mock("../discover.js", async (o) => (await import("./loop-driver-golden.js")).fakeDiscover(await o()));
vi.mock("../repo-audit.js", async (o) => (await import("./loop-driver-golden.js")).fakeRepoAudit(await o()));
vi.mock("../cross-run-memory.js", async (o) => (await import("./loop-driver-golden.js")).fakeCrossRunMemory(await o()));
vi.mock("../../flow/run-artifacts.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeRunArtifacts(await o()),
);
vi.mock("../../flow/artifact-io.js", async (o) => (await import("./loop-driver-golden.js")).fakeArtifactIo(await o()));
vi.mock("../discovery-persistence.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeDiscoveryPersistence(await o()),
);
vi.mock("../discovery-context-format.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeContextFormat(await o()),
);
vi.mock("../discovery-ecosystem.js", async (o) => (await import("./loop-driver-golden.js")).fakeEcosystem(await o()));
vi.mock("../../models/registry.js", async (o) => (await import("./loop-driver-golden.js")).fakeRegistry(await o()));
vi.mock("../../ee/bb-retrieval.js", async (o) => (await import("./loop-driver-golden.js")).fakeBB(await o()));
vi.mock("../../ee/intercept.js", async (o) => (await import("./loop-driver-golden.js")).fakeIntercept(await o()));
vi.mock("../../council/stance-recall.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeStanceRecall(await o()),
);
vi.mock("../../council/debate.js", async (o) => (await import("./loop-driver-golden.js")).fakeDebate(await o()));
vi.mock("../../council/cost.js", async (o) => (await import("./loop-driver-golden.js")).fakeCost(await o()));
vi.mock("../../ee/workflow-event.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeWorkflowEvent(await o()),
);
vi.mock("../assumption-ledger.js", async (o) => (await import("./loop-driver-golden.js")).fakeAssumptions(await o()));
vi.mock("../undebated-criteria-gate.js", async (o) => (await import("./loop-driver-golden.js")).fakeGate(await o()));
vi.mock("../layout-convention.js", async (o) => (await import("./loop-driver-golden.js")).fakeLayout(await o()));
vi.mock("../spec-layout-check.js", async (o) => (await import("./loop-driver-golden.js")).fakeSpecLayout(await o()));
vi.mock("../../flow/hierarchy.js", async (o) => (await import("./loop-driver-golden.js")).fakeHierarchy(await o()));
vi.mock("../typed-artifacts.js", async (o) => (await import("./loop-driver-golden.js")).fakeTypedArtifacts(await o()));
vi.mock("../../council/preflight.js", async (o) => (await import("./loop-driver-golden.js")).fakePreflight(await o()));
vi.mock("../phase-budget.js", async (o) => (await import("./loop-driver-golden.js")).fakePhaseBudget(await o()));
vi.mock("../../council/interaction-sink.js", async (o) =>
  (await import("./loop-driver-golden.js")).fakeInteractionSink(await o()),
);

const s = (over: Partial<LdScript>): LdScript => ({ ...defaultScript(), ...over });
const text = (r: GoldenRecord) => r.chunks.join("\n");
const calls = (r: GoldenRecord) => r.calls.join("\n");

describe("happy paths", () => {
  it("greenfield: discover → gather → research → scoping → approved", async () => {
    const r = await runGolden(s({ gather: { ...defaultScript().gather, emit: ["q-persona", "q-scope"] } }));
    expect(r.result).toContain('"stage":"approved"');
    expect(text(r)).toContain("Ready to Sprint");
    expect(r).toMatchSnapshot();
  });

  it("existing project: prefills, prior runs, spend warnings, project context, assumptions, budget, layout", async () => {
    const r = await runGolden(
      s({
        multiProvider: true,
        tierPolicy: "decision",
        discovery: {
          hasProject: true,
          prefilled: [
            ["tech-constraints", "TypeScript"],
            ["persona", "manifest persona"],
          ],
        },
        audit: { hasProject: true, testFramework: "vitest", hasCoverageConfig: true },
        prior: { runs: 2, digest: "  earlier decisions  " },
        projectCtx: true,
        councilStats: true,
        budgetStop: "rounds",
        assumptions: 1,
        layout: "conv",
        specLayout: "mismatch",
        phaseWarn: ["discover", "gather", "research", "scoping"],
      }),
      { skipPriorContext: true },
    );
    expect(calls(r)).toContain("council_panel_tier");
    expect(text(r)).toContain("Assumptions Recorded");
    expect(r).toMatchSnapshot();
  });

  it("single participant: no tier policy; empty roster repeats the leader", async () => {
    const one = await runGolden(s({ participants: [{ role: "implement", model: "m-a" }] }));
    const none = await runGolden(s({ participants: [], webNative: ["m-leader"] }));
    expect(calls(one)).not.toContain("tierPolicy");
    expect({ one, none }).toMatchSnapshot();
  });

  it("existing project without prefills, prior chat conversation, long idea", async () => {
    const r = await runGolden(s({ discovery: { hasProject: true, prefilled: [] } }), {
      conversationContext: "  user discussed caching  ",
      idea: "Golden long idea about caching layers extraordinarilylongwordthatcrossesthelimit end",
    });
    expect(calls(r)).toContain("Prior conversation (from the chat before /ideal)");
    expect(r).toMatchSnapshot();
  });

  it("debug drain (MUONROI_DEBUG_LEADER=1) yields the same chunks", async () => {
    const prev = process.env.MUONROI_DEBUG_LEADER;
    process.env.MUONROI_DEBUG_LEADER = "1";
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const r = await runGolden(
        s({ gather: { ...defaultScript().gather, emit: ["q-one", "q-two"], tailEmit: ["t-one", "t-two"] } }),
      );
      expect(write.mock.calls.some((c) => String(c[0]).startsWith("[drain] final-flush: type=content"))).toBe(true);
      expect(write.mock.calls.some((c) => String(c[0]).startsWith("[drain] yield-chunk: type=council_question"))).toBe(
        true,
      );
      expect(write.mock.calls.some((c) => String(c[0]).startsWith("[drain] gather-done"))).toBe(true);
      expect(r).toMatchSnapshot();
    } finally {
      write.mockRestore();
      if (prev === undefined) delete process.env.MUONROI_DEBUG_LEADER;
      else process.env.MUONROI_DEBUG_LEADER = prev;
    }
  });
});

describe("setup", () => {
  it("tier policy throws: keeps the resolved roster", async () => {
    const r = await runGolden(s({ tierPolicy: "throw" }));
    expect(calls(r)).toContain("member tier policy failed");
    expect(r).toMatchSnapshot();
  });

  it("C-v2 resume: checkpoint + inputs skip discover and gather", async () => {
    const r = await runGolden(
      s({
        checkpoints: [{ roundCount: 3 }, { roundCount: 3 }],
        inputs: { conversationContext: "restored context", criteria: ["r-one"] },
        projectCtx: true,
      }),
    );
    expect(text(r)).toContain("Resuming an interrupted council debate (round 4)");
    // B1 (recorded, not fixed): the restored context already holds the project context.
    expect(calls(r)).toContain('"conversationContext":"restored context\\n\\nProject Context:\\nformatted(pc)"');
    expect(calls(r)).not.toContain("discoverProject");
    expect(r).toMatchSnapshot();
  });

  it("checkpoint without inputs: logs and runs fresh", async () => {
    const r = await runGolden(s({ checkpoints: [{ roundCount: 2 }] }));
    expect(calls(r)).toContain("debate-inputs.json missing");
    expect(r).toMatchSnapshot();
  });

  it("audit sink throws: logLoopEvent logs and the FSM continues", async () => {
    const r = await runGolden(s({ auditSinkThrows: true }));
    expect(calls(r)).toContain("logLoopEvent failed");
    expect(r.result).toContain('"stage":"approved"');
    expect(r).toMatchSnapshot();
  });
});

describe("discover + gather", () => {
  it("context.md write failure is non-critical", async () => {
    const r = await runGolden(s({ contextDocThrows: true }));
    expect(r.result).toContain('"stage":"approved"');
    expect(r).toMatchSnapshot();
  });

  it("insufficient resolution halts at gather", async () => {
    const r = await runGolden(s({ gather: { ...defaultScript().gather, unanswered: 2, emit: ["q-one"] } }));
    expect(r.result).toContain("insufficient_resolution");
    expect(r).toMatchSnapshot();
  });

  it("one unresolved dimension still proceeds", async () => {
    const r = await runGolden(s({ gather: { ...defaultScript().gather, unanswered: 1, fields: 1 } }));
    expect(r.result).toContain('"stage":"approved"');
    expect(r).toMatchSnapshot();
  });

  it("gather throws after emitting: chunks drained, error rethrown", async () => {
    const r = await runGolden(
      s({ gather: { ...defaultScript().gather, emit: ["q-one"], tailEmit: ["t-one"], throws: "gather boom" } }),
    );
    expect(r.result).toBe("THREW gather boom");
    expect(r).toMatchSnapshot();
  });
});

describe("research", () => {
  it("ecosystem bias on", async () => {
    const r = await runGolden(s({ ecosystem: "on" }));
    expect(calls(r)).toContain("eco researcher lens");
    expect(r).toMatchSnapshot();
  });

  it("ecosystem bias probe throws", async () => {
    const r = await runGolden(s({ ecosystem: "throw" }));
    expect(calls(r)).toContain("ecosystem-bias");
    expect(r).toMatchSnapshot();
  });

  it("web reroute to a cheaper reachable web model", async () => {
    const r = await runGolden(
      s({ webNative: [], webModels: [{ id: "m-b", tier: "balanced" }], premium: ["m-leader"] }),
    );
    expect(r).toMatchSnapshot();
  });

  it("web reroute to an unpinned flagship records the panel tier", async () => {
    const r = await runGolden(
      s({
        tierPolicy: "decision",
        webNative: [],
        webModels: [{ id: "m-leader", tier: "premium" }],
        premium: ["m-leader"],
      }),
    );
    expect(calls(r)).toContain("no non-flagship native web-research model is reachable");
    expect(r).toMatchSnapshot();
  });

  it("web reroute to a pinned flagship, no prior tier decision", async () => {
    const r = await runGolden(
      s({
        webNative: [],
        webModels: [{ id: "m-leader", tier: "premium" }],
        premium: ["m-leader"],
        pinned: ["m-leader"],
      }),
    );
    expect(r).toMatchSnapshot();
  });

  it("flagship-only web model, no prior tier decision", async () => {
    const r = await runGolden(
      s({ webNative: [], webModels: [{ id: "m-leader", tier: "premium" }], premium: ["m-leader"] }),
    );
    expect(r).toMatchSnapshot();
  });

  it("no reachable web model: degraded", async () => {
    const r = await runGolden(s({ webNative: [], webModels: [] }));
    expect(calls(r)).toContain("research_web_degraded");
    expect(r).toMatchSnapshot();
  });

  it("BB active from the intent trace", async () => {
    const r = await runGolden(s({ bb: { trace: true, infer: false, context: "block" } }), {
      intentTrace: { targetFramework: "muonroi-building-block" },
    });
    expect(calls(r)).not.toContain("inferBBFromPrompt");
    expect(r).toMatchSnapshot();
  });

  it("BB inferred from the prompt mutates the trace; empty block", async () => {
    const r = await runGolden(s({ bb: { trace: false, infer: true, context: "empty" } }));
    expect(r.intentTrace).toContain("muonroi-building-block");
    expect(r).toMatchSnapshot();
  });

  it("BB inferred without a trace; context throws", async () => {
    const r = await runGolden(s({ bb: { trace: false, infer: true, context: "throw" } }), { intentTrace: null });
    expect(calls(r)).toContain("bb-context");
    expect(r).toMatchSnapshot();
  });

  it("BB infer throws", async () => {
    const r = await runGolden(s({ bb: { trace: false, infer: "throw", context: "block" } }));
    expect(calls(r)).toContain("bb-infer");
    expect(r).toMatchSnapshot();
  });

  it("debate throws after a checkpointed round: resumes once", async () => {
    const r = await runGolden(
      s({
        checkpoints: [null, null, { roundCount: 2 }],
        debate: [
          { messages: ["Researcher"], throws: "provider 503" },
          { messages: ["Skeptic"], state: {} },
        ],
      }),
    );
    expect(text(r)).toContain("resuming from round 3");
    expect(r.result).toContain('"stage":"approved"');
    expect(r).toMatchSnapshot();
  });

  it("debate retries exhausted: rethrows", async () => {
    const r = await runGolden(
      s({
        checkpoints: [null, null, { roundCount: 2 }, { roundCount: 3 }],
        debate: [{ throws: "provider 503" }, { throws: "provider 504" }],
      }),
    );
    expect(r.result).toBe("THREW provider 504");
    expect(r).toMatchSnapshot();
  });

  it("debate throws with MUONROI_DEBATE_RESUME_RETRIES=0 and before round 1", async () => {
    const zero = await runGolden(
      s({ checkpoints: [null, null, { roundCount: 2 }], debate: [{ throws: "no retry" }], debateRetriesEnv: "0" }),
    );
    const early = await runGolden(s({ checkpoints: [null, null, { roundCount: 0 }], debate: [{ throws: "early" }] }));
    expect(zero.result).toBe("THREW no retry");
    expect(early.result).toBe("THREW early");
    expect({ zero, early }).toMatchSnapshot();
  });

  it("debate without running summary or findings; research.md write fails; assumptions throw", async () => {
    const r = await runGolden(
      s({
        debate: [{ state: { runningSummary: undefined, researchFindings: undefined, roundCount: undefined } }],
        researchDocThrows: true,
        assumptions: "throw",
      }),
    );
    expect(r).toMatchSnapshot();
  });

  it("undebated gate halts", async () => {
    const r = await runGolden(s({ gate: { proceed: false, action: "council", undebated: [1] } }));
    expect(r.result).toContain("undebated_criteria");
    expect(r).toMatchSnapshot();
  });

  it("undebated gate narrows the spec", async () => {
    const r = await runGolden(s({ gate: { proceed: true, action: "narrow", undebated: [0, 2] } }));
    expect(calls(r)).toContain('runPreflight criteria=["c-two"]');
    expect(r).toMatchSnapshot();
  });
});

describe("scoping", () => {
  it("synthesis parse fails once, compact retry recovers", async () => {
    const r = await runGolden(s({ synthesis: ["no json here", SPEC_JSON] }));
    expect(text(r)).toContain("Retrying once with a compact prompt");
    expect(r.result).toContain('"stage":"approved"');
    expect(r).toMatchSnapshot();
  });

  it("synthesis truncated twice: bail with phase error", async () => {
    const r = await runGolden(s({ synthesis: [`{"idea": "${"y".repeat(900)}`, '{"idea": "cut again'] }));
    expect(r.result).toContain("failed_to_synthesize_spec");
    expect(r).toMatchSnapshot();
  });

  it("synthesis retry LLM throws: bail keeps attempt 1's verdict", async () => {
    const r = await runGolden(s({ synthesis: ["[1,2]", "THROW:retry provider down"] }));
    expect(r).toMatchSnapshot();
  });

  it("synthesis LLM throws: error status and rethrow", async () => {
    const r = await runGolden(s({ synthesis: ["THROW:synthesis provider down"] }));
    expect(r.result).toBe("THREW synthesis provider down");
    expect(r).toMatchSnapshot();
  });

  it("layout scan, spec-layout check, hierarchy and tasks failures are non-critical", async () => {
    const r = await runGolden(s({ layout: "throw", specLayout: "throw", hierarchyThrows: true, tasksThrows: true }));
    expect(r.result).toContain('"stage":"approved"');
    expect(r).toMatchSnapshot();
  });

  it("spec without mvp: hierarchy falls back to the idea", async () => {
    const r = await runGolden(s({ synthesis: [JSON.stringify({ persona: "p", architecture: "a" })] }));
    expect(r).toMatchSnapshot();
  });

  it("synthesis JSON.parse throws twice", async () => {
    const r = await runGolden(s({ synthesis: ['{"a": 1,}', '{"b": 2,}'] }));
    expect(r.result).toContain("failed_to_synthesize_spec");
    expect(r).toMatchSnapshot();
  });

  it("preflight rejected: halted", async () => {
    const r = await runGolden(s({ preflight: { approve: false } }));
    expect(r.result).toContain("user_rejected_spec");
    expect(r).toMatchSnapshot();
  });
});
