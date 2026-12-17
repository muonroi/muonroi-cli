/**
 * F3 — a council whose leader control steps fell back must say so.
 *
 * Council probes 1 and 2 (2026-12-16): the leader's panel_select / evaluate /
 * plan_debate calls all failed, the debate ran on a default roster and generic
 * stances, yet the record said `confidence: { level: "high" }` and nothing on
 * screen said the run was degraded. These tests pin the record field, the
 * confidence cap and the visible DEGRADED line.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CouncilMemoryRecord, CouncilStats } from "../types.js";

vi.mock("../../storage/index", () => ({
  appendSystemMessage: vi.fn(),
  appendMessages: vi.fn(),
  loadTranscript: vi.fn().mockReturnValue([]),
  logInteraction: vi.fn(),
}));
vi.mock("../../ee/council-bridge.js", () => ({
  queryExperience: vi.fn().mockResolvedValue({ warnings: [] }),
}));
vi.mock("../../ee/intercept.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ee/intercept.js")>();
  return { ...actual, getDefaultEEClient: () => ({ recall: async () => null }) };
});
vi.mock("../../ee/judge.js", () => ({
  judgeCouncilOutcome: vi.fn().mockResolvedValue({ confidence: 0.8, reason: "test" }),
}));
vi.mock("../../ee/phase-outcome.js", () => ({ recordCouncilOutcome: vi.fn() }));
vi.mock("../../pil/pipeline.js", () => ({
  runPipeline: vi.fn().mockResolvedValue({
    taskType: "research",
    domain: "backend",
    outputStyle: "balanced",
    grayAreas: [],
  }),
}));
vi.mock("../leader.js", () => ({
  resolveLeaderModelDetailed: vi.fn().mockResolvedValue({ modelId: "mock-leader", promotedFrom: null }),
  resolveParticipants: vi.fn().mockResolvedValue([
    { role: "implement", model: "mock-a", position: "" },
    { role: "verify", model: "mock-b", position: "" },
  ]),
  buildCouncilCandidatePool: vi.fn().mockResolvedValue([
    { model: "mock-a", description: "model a" },
    { model: "mock-b", description: "model b" },
  ]),
  pickCouncilTaskModel: vi.fn((_task: string, leader: string) => leader),
}));
vi.mock("../debate-planner.js", () => ({
  // biome-ignore lint/correctness/useYield: mock returns immediately; consumer drains via .next()
  planDebate: vi.fn().mockImplementation(async function* () {
    return {
      intentSummary: "Test debate intent",
      stances: [
        { name: "Analyst", lens: "Analyze carefully" },
        { name: "Critic", lens: "Challenge assumptions" },
      ],
      outputShape: {
        kind: "evaluation",
        sections: [{ key: "findings", heading: "Findings", prompt: "List key findings", shape: "list" }],
        guardrails: [],
      },
    };
  }),
}));
vi.mock("../context.js", () => ({
  buildCouncilContext: vi.fn().mockReturnValue("mock context"),
  buildProjectSnapshot: vi.fn().mockResolvedValue({ snapshot: "", isEmpty: true }),
}));
vi.mock("../../utils/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/settings.js")>();
  return {
    ...actual,
    isCouncilMultiProviderPreferred: vi.fn().mockReturnValue(false),
    getCouncilExperienceMode: vi.fn().mockReturnValue("off"),
    loadMcpServers: vi.fn().mockReturnValue([]),
    loadUserSettings: vi.fn().mockReturnValue({
      apiKey: undefined,
      defaultModel: "mock-model",
      providers: {},
      roleModels: {},
    }),
  };
});

const SYNTHESIS_JSON = JSON.stringify({
  type: "evaluation",
  summary: "Council found strong evidence in docs/Council.md:42 and the research notes.",
  findings: ["docs/Council.md:42 shows the flow"],
  plan: { steps: [], estimatedComplexity: "trivial", prerequisites: [] },
});
const PANEL_JSON = JSON.stringify({ members: [{ model: "mock-a" }, { model: "mock-b" }] });
const RESEARCH_NEED_JSON = JSON.stringify({ needsResearch: false, reason: "strategy question" });

function buildLLM(opts: { panelSelectError?: Error; researchNeedError?: Error; evalFails?: "leader" | "all" } = {}) {
  return {
    generate: vi.fn(async (model: string, system: string) => {
      if (system.includes("assembling a debate panel")) {
        if (opts.panelSelectError) throw opts.panelSelectError;
        return PANEL_JSON;
      }
      if (system.includes("deciding whether a codebase research phase is needed")) {
        if (opts.researchNeedError) throw opts.researchNeedError;
        return RESEARCH_NEED_JSON;
      }
      if (system.includes("discussion moderator evaluating whether")) {
        if (opts.evalFails === "all" || (opts.evalFails === "leader" && model === "mock-leader")) {
          throw new Error(`upstream 502 on ${model}`);
        }
      }
      return SYNTHESIS_JSON;
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- [docs/Council.md:42] flow"),
    debate: vi.fn().mockResolvedValue({
      text: "Position text [CONFIRMED via docs/Council.md:42]",
      toolCalls: [],
    }),
  };
}

type Chunk = {
  type?: string;
  content?: string;
  councilQuestion?: { phase?: string; options: Array<{ label: string; description: string }>; defaultIndex: number };
};

async function runOnce(
  llm: ReturnType<typeof buildLLM>,
  opts: { postDebate?: boolean; answer?: string; councilStats?: CouncilStats; sprintRunDir?: string } = {},
) {
  const { runCouncil } = await import("../index.js");
  const onCouncilRecord = vi.fn(async (_record: CouncilMemoryRecord) => {});
  const onPostDebateAction = vi.fn();
  const paidCalls = () =>
    llm.generate.mock.calls.length + llm.debate.mock.calls.length + llm.research.mock.calls.length;
  let callsAtCard = -1;
  const chunks: Chunk[] = [];
  const gen = runCouncil(
    "Should we use gRPC internally?",
    "mock-model",
    [],
    opts.postDebate || opts.sprintRunDir ? "f3-session" : undefined,
    llm,
    vi.fn(async () => {
      callsAtCard = paidCalls();
      return opts.answer ?? "save_exit";
    }),
    vi.fn(async () => true),
    async function* () {
      yield { type: "done" };
    },
    opts.sprintRunDir
      ? {
          skipClarification: true,
          suppressPreDebateCards: true,
          suppressPostDebate: true,
          sprintPlanningMode: true,
          autoApprovePreflight: true,
          skipResearch: true,
          runDir: opts.sprintRunDir,
          onCouncilRecord,
          ...(opts.councilStats ? { councilStats: opts.councilStats } : {}),
        }
      : opts.postDebate
        ? { skipClarification: true, suppressPreDebateCards: true, onCouncilRecord, onPostDebateAction }
        : {
            skipClarification: true,
            suppressPreDebateCards: true,
            suppressPostDebate: true,
            onCouncilRecord,
            ...(opts.councilStats ? { councilStats: opts.councilStats } : {}),
          },
  );
  let step = await gen.next();
  while (!step.done) {
    chunks.push(step.value as Chunk);
    step = await gen.next();
  }
  expect(onCouncilRecord).toHaveBeenCalledTimes(1);
  return {
    record: onCouncilRecord.mock.calls[0]![0] as CouncilMemoryRecord,
    chunks,
    callsAtCard,
    callsAtEnd: paidCalls(),
    postDebateAction: onPostDebateAction.mock.calls.at(-1)?.[0] as string | undefined,
  };
}

describe("F3 — degraded council record", () => {
  beforeEach(() => {
    vi.stubEnv("MUONROI_TASK_AWARE_PANEL", "1");
  });

  it("records a panel_select entry, caps confidence at low and shows a DEGRADED line", async () => {
    const { record, chunks } = await runOnce(
      buildLLM({ panelSelectError: new Error("insufficient_quota: credit balance exhausted") }),
    );

    expect(record.degraded).toEqual([
      { phase: "panel_select", reason: expect.stringContaining("insufficient_quota"), severity: "degraded" },
    ]);
    expect(record.confidence.level).toBe("low");
    const visible = chunks
      .filter((c) => c.type === "content")
      .map((c) => c.content ?? "")
      .join("");
    expect(visible).toContain("DEGRADED: panel_select");

    // The follow-up turn digest of the persisted record shows it too.
    const { buildCouncilContext } = await vi.importActual<typeof import("../context.js")>("../context.js");
    const digest = buildCouncilContext([
      { role: "system", content: `[Council Memory] ${JSON.stringify(record)}` },
    ] as Parameters<typeof buildCouncilContext>[0]);
    expect(digest).toContain("DEGRADED: panel_select");
    expect(digest).toContain("confidence: **low**");
  });

  it("healthy run: degraded is empty and confidence keeps its evidence-density level (golden)", async () => {
    const { record, chunks } = await runOnce(buildLLM());

    expect(record.degraded).toEqual([]);
    const density = record.confidence.evidenceDensity;
    const expected = density >= 0.6 ? "high" : density >= 0.3 ? "medium" : "low";
    expect(record.confidence.level).toBe(expected);
    const visible = chunks
      .filter((c) => c.type === "content")
      .map((c) => c.content ?? "")
      .join("");
    expect(visible).not.toContain("DEGRADED:");
  });

  it("F3b: the caller's CouncilStats carries the same degraded steps as the record (no onCouncilRecord needed)", async () => {
    const councilStats: CouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
    const { record } = await runOnce(buildLLM({ panelSelectError: new Error("insufficient_quota") }), {
      councilStats,
    });
    expect(record.degraded?.length).toBe(1);
    expect(councilStats.degraded).toEqual(record.degraded);
  });

  it("F3b: a healthy run leaves stats.degraded empty", async () => {
    const councilStats: CouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
    await runOnce(buildLLM(), { councilStats });
    expect(councilStats.degraded ?? []).toEqual([]);
  });

  it("I1: a degraded council leaves an existing decisions.lock.md untouched; a healthy one writes it", async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "f3-lock-"));
    try {
      const lock = join(dir, "decisions.lock.md");
      writeFileSync(lock, "PRIOR HEALTHY LOCK", "utf8");
      await runOnce(buildLLM({ panelSelectError: new Error("insufficient_quota") }), { sprintRunDir: dir });
      expect(readFileSync(lock, "utf8")).toBe("PRIOR HEALTHY LOCK");

      rmSync(lock);
      await runOnce(buildLLM({ panelSelectError: new Error("insufficient_quota") }), { sprintRunDir: dir });
      expect(existsSync(lock)).toBe(false);

      await runOnce(buildLLM(), { sprintRunDir: dir });
      expect(readFileSync(lock, "utf8")).toContain("Council");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M5: a council that bails after a degrading step still reports it on stats.degraded", async () => {
    const councilStats: CouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
    const { runCouncil } = await import("../index.js");
    const controller = new AbortController();
    const llm = buildLLM({ panelSelectError: new Error("insufficient_quota") });
    // Abort once the leader's round evaluation starts: panel_select has already degraded by then.
    llm.generate.mockImplementation(async (_m: string, system: string) => {
      if (system.includes("assembling a debate panel")) throw new Error("insufficient_quota");
      if (system.includes("deciding whether a codebase research phase is needed")) return RESEARCH_NEED_JSON;
      controller.abort();
      return SYNTHESIS_JSON;
    });
    const gen = runCouncil(
      "Should we use gRPC internally?",
      "mock-model",
      [],
      undefined,
      llm,
      vi.fn(async () => "save_exit"),
      vi.fn(async () => true),
      async function* () {
        yield { type: "done" };
      },
      {
        skipClarification: true,
        suppressPreDebateCards: true,
        suppressPostDebate: true,
        signal: controller.signal,
        councilStats,
      },
    );
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    expect(step.value).toBeNull();
    expect(councilStats.bailReason?.kind).toBe("aborted");
    expect(councilStats.degraded?.map((d) => d.phase)).toEqual(["panel_select"]);
  });

  it("an old record without `degraded` renders no DEGRADED line", async () => {
    const { buildCouncilContext } = await vi.importActual<typeof import("../context.js")>("../context.js");
    const legacy = {
      topic: "t",
      leaderModel: "mock-leader",
      confidence: { level: "high", evidenceDensity: 0.7, rounds: 2 },
      synthesis: "s",
    };
    const digest = buildCouncilContext([
      { role: "system", content: `[Council Memory] ${JSON.stringify(legacy)}` },
    ] as Parameters<typeof buildCouncilContext>[0]);
    expect(digest).toContain("confidence: **high**");
    expect(digest).not.toContain("DEGRADED");
  });

  const visibleOf = (chunks: Chunk[]) =>
    chunks
      .filter((c) => c.type === "content")
      .map((c) => c.content ?? "")
      .join("");

  it("I1: a round eval recovered on a fallback model is RECOVERED — no cap, no DEGRADED line", async () => {
    const { record, chunks } = await runOnce(buildLLM({ evalFails: "leader" }));
    const evals = (record.degraded ?? []).filter((d) => d.phase === "evaluate");
    expect(evals.length).toBeGreaterThan(0);
    expect(evals.every((d) => d.severity === "recovered" && d.reason.includes("recovered on a fallback model"))).toBe(
      true,
    );
    const density = record.confidence.evidenceDensity;
    expect(record.confidence.level).toBe(density >= 0.6 ? "high" : density >= 0.3 ? "medium" : "low");
    expect(visibleOf(chunks)).toContain("RECOVERED: evaluate");
    expect(visibleOf(chunks)).not.toContain("DEGRADED:");
  });

  it("I1: a round eval nobody could produce is DEGRADED and caps confidence", async () => {
    const { record, chunks } = await runOnce(buildLLM({ evalFails: "all" }));
    expect(
      (record.degraded ?? []).some(
        (d) => d.phase === "evaluate" && d.severity === "degraded" && d.reason.includes("evaluation unavailable"),
      ),
    ).toBe(true);
    expect(record.confidence.level).toBe("low");
    expect(visibleOf(chunks)).toContain("DEGRADED: evaluate");
  });

  it("I1: a research-need failure is RECOVERED and recorded once (no pre-check double count)", async () => {
    const { record, chunks } = await runOnce(buildLLM({ researchNeedError: new Error("401 bad key") }));
    const research = (record.degraded ?? []).filter((d) => d.phase === "research_need");
    expect(research).toEqual([
      { phase: "research_need", reason: expect.stringContaining("401"), severity: "recovered" },
    ]);
    expect(visibleOf(chunks)).not.toContain("DEGRADED:");
    expect(visibleOf(chunks)).toContain("RECOVERED: research_need");
  });

  it("I5: a degraded run defaults to an honest Stop, offers no implement and spends no paid call after the card", async () => {
    // Empty submit = "take the card's default".
    const { record, chunks, callsAtCard, callsAtEnd, postDebateAction } = await runOnce(
      buildLLM({ panelSelectError: new Error("insufficient_quota") }),
      { postDebate: true, answer: "" },
    );
    expect(record.confidence.level).toBe("low");
    // Precondition for the regression: grounding itself is not low.
    expect(record.confidence.evidenceDensity).toBeGreaterThanOrEqual(0.3);
    const card = chunks.find((c) => c.type === "council_question" && c.councilQuestion?.phase === "post-debate");
    expect(card).toBeDefined();
    const q = card!.councilQuestion as unknown as {
      options: Array<{ label: string; description: string; value: string }>;
      defaultIndex: number;
    };
    const def = q.options[q.defaultIndex]!;
    expect(def.label).toBe("Stop — council degraded; rerun /council later");
    expect(def.value).toBe("save_exit");
    expect(def.description).toContain("DEGRADED: panel_select");
    expect(q.options.some((o) => o.value === "implement")).toBe(false);
    expect(q.options.filter((o) => o.value === "save_exit")).toHaveLength(1);
    expect(q.options.some((o) => o.label.startsWith("Raise confidence"))).toBe(false);
    expect(q.options.map((o) => o.description).join(" ")).not.toContain("evidence density stayed at 0");
    // The default does what it says: stop, with no further paid model call.
    expect(postDebateAction).toBe("save_exit");
    expect(callsAtCard).toBeGreaterThan(0);
    expect(callsAtEnd).toBe(callsAtCard);
  });

  it("I5: a typed 'implement' on a degraded run is refused without a paid planner call", async () => {
    const { callsAtCard, callsAtEnd, postDebateAction, chunks } = await runOnce(
      buildLLM({ panelSelectError: new Error("insufficient_quota") }),
      { postDebate: true, answer: "implement" },
    );
    expect(postDebateAction).toBe("save_exit");
    expect(callsAtEnd).toBe(callsAtCard);
    expect(
      chunks
        .filter((c) => c.type === "content")
        .map((c) => c.content ?? "")
        .join(""),
    ).toContain("implement is unavailable for a degraded council");
  });
});
