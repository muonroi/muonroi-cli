/**
 * Golden-record helper for `runCouncil` (council/index.ts).
 *
 * Drives a REAL `runCouncil` with every collaborator that talks to a model,
 * the network, the session DB or the clock replaced by a scripted fake, and
 * reduces what the run produced to a stable, comparable record:
 *   - `transcript`: the yielded StreamChunks, one line per chunk, timings scrubbed;
 *   - `stats`: the by-reference CouncilStats fields callers read (phases by name);
 *   - `ret`: the generator's return value;
 *   - `postDebateActions`: every `onPostDebateAction` call;
 *   - `writes`: storage side effects in order (system messages, interaction rows,
 *     session status, council record, decisions lock, FLOW gate token);
 *   - `calls`: what runCouncil handed its collaborators (debate topic, synthesis
 *     passes, planner/review/execution calls, answers) and the idealTrace markers.
 *
 * The phase-2 split of runCouncil moves this code between modules; these
 * records must stay byte-identical across every move commit.
 *
 * Test files wire the fakes with `vi.mock(path, async (orig) => (await import("./council-golden.js")).fakeX(await orig()))`
 * (see council-golden-pre.test.ts). This module therefore imports only types and node builtins
 * statically: a mocked module reached from here (e.g. workflow/paths.js -> utils/settings.js)
 * would wait on its own factory. Everything else is imported lazily inside the fakes.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StreamChunk } from "../../types/index.js";
import type { PlanPhase } from "../plan-artifact.js";
import type {
  ClarifiedSpec,
  CouncilDegradedStep,
  CouncilMemoryRecord,
  CouncilParticipant,
  CouncilStats,
  DebatePlan,
  DebateState,
  EnhancedCouncilOutcome,
} from "../types.js";

/** `planningArtifact` from workflow/paths.js, loaded after the mocks are in place. */
async function planningArtifact(cwd: string, name: string): Promise<string> {
  return (await import("../../workflow/paths.js")).planningArtifact(cwd, name);
}

export interface SynthesisResult {
  outcome: EnhancedCouncilOutcome | null;
  plan: { steps: Array<{ description: string; priority: "high" | "medium" | "low" }> } | null;
  synthesisText: string;
  synthesisFailReason?: string;
}

export interface GoldenScript {
  leader: {
    modelId: string;
    promotedFrom: null | { modelId: string; tier?: string };
    defaulted?: { reason: string };
  };
  participants: CouncilParticipant[];
  /** Task-aware panel pick: a roster, `"throw"`, or undefined (flag off). */
  taskAwarePanel?: Array<{ role: string; model: string }> | "throw";
  /** Tier decision the member tier policy reports for the default roster. */
  tierDecision?: Record<string, unknown>;
  pil: Record<string, unknown> | "throw";
  /** Clarifier spec override (criteria the clarifier / inference produce). */
  criteria: string[];
  inferThrows?: boolean;
  /** Abort this controller from inside the clarifier. */
  abortInClarify?: AbortController;
  researchNeed: boolean | "throw";
  experienceMode: "off" | "advisory";
  eeWarnings: string[];
  debatePlan: DebatePlan;
  abortAfterPlan?: AbortController;
  /** Built from what runDebate received; defaults to a healthy two-panelist debate. */
  debateState: (spec: ClarifiedSpec, participants: CouncilParticipant[]) => DebateState;
  /** Leader steps the (fake) debate reports through `onDegraded`. */
  debateDegraded: CouncilDegradedStep[];
  /** USD billed against the council's stats by the (fake) debate. */
  debateUsd: number;
  abortAfterDebate?: AbortController;
  /** Queue of synthesis results; the last entry repeats. */
  synthesis: SynthesisResult[];
  abortAfterSynthesis?: AbortController;
  /** Queue of planner outcomes (implement path); the last entry repeats. */
  planner: Array<{ ok: true } | { ok: false; reason: string; message: string }>;
  review: { verdict: "approve" | "revise" | "block"; concerns: string[]; degraded?: { phases: string[] } };
  execution: "ok" | Error;
  judge: { confidence: number; reason: string };
  hardGate: boolean;
}

export interface GoldenRecord {
  transcript: string[];
  stats: Record<string, unknown>;
  ret: string | null;
  postDebateActions: string[];
  writes: string[];
  calls: string[];
}

const FINDINGS_PLAN = {
  intentSummary: "Decide the transport",
  stances: [
    { name: "Analyst", lens: "Analyze carefully" },
    { name: "Critic", lens: "Challenge assumptions" },
  ],
  outputShape: {
    kind: "evaluation",
    sections: [{ key: "findings", heading: "Findings", prompt: "List", shape: "list" }],
    guardrails: [],
  },
} as unknown as DebatePlan;

export const OUTCOME = {
  summary: "Use gRPC for internal calls.",
  agreed: ["gRPC internally"],
  recommendation: "Adopt gRPC behind a feature flag.",
  sections: { findings: ["docs/Council.md:42 shows the flow"] },
} as unknown as EnhancedCouncilOutcome;

export const GOOD_SYNTHESIS: SynthesisResult = {
  outcome: OUTCOME,
  plan: null,
  synthesisText: "## Decision\nUse gRPC for internal calls; keep REST at the edge.",
};

export const PLAN_PHASES: PlanPhase[] = [
  {
    id: "P0",
    title: "Sentinel",
    steps: ["Add the spy"],
    files: ["src/a.ts"],
    acceptance: ["Sentinel wins end to end"],
    verify: "exit 0",
    done: false,
  },
];

export function healthyDebate(spec: ClarifiedSpec, participants: CouncilParticipant[]): DebateState {
  return {
    spec,
    exchangeLogs: new Map([
      ["round-1", ["Analyst: gRPC wins on latency", "  ", "Critic: [debate failed: socket closed]"]],
      ["round-2", ["Critic: agreed with a flag"]],
    ]),
    runningSummary: "",
    roundCount: 2,
    active: participants.map((p, i) => ({ ...p, position: `final position ${i}` })),
    finalEvidenceDensity: 0.75,
    finalTaggedClaims: 4,
    archive: [],
    openingFailures: [],
    finalCriteriaMet: spec.successCriteria.map(() => true),
    elapsedMs: 61_000,
  };
}

export function defaultScript(): GoldenScript {
  return {
    leader: { modelId: "mock-leader", promotedFrom: null },
    participants: [
      { role: "analyst", model: "mock-a", position: "" },
      { role: "critic", model: "mock-b", position: "" },
    ] as unknown as CouncilParticipant[],
    pil: { taskType: "research", domain: "backend", outputStyle: "balanced", grayAreas: [] },
    criteria: ["Pick a transport"],
    researchNeed: false,
    experienceMode: "off",
    eeWarnings: [],
    debatePlan: FINDINGS_PLAN,
    debateState: healthyDebate,
    debateDegraded: [],
    debateUsd: 0.25,
    synthesis: [GOOD_SYNTHESIS],
    planner: [{ ok: true }],
    review: { verdict: "approve", concerns: [] },
    execution: "ok",
    judge: { confidence: 0.8, reason: "solid" },
    hardGate: false,
  };
}

/** The live script + recorders the fakes read and write. Reset by `runGolden`. */
export const golden = {
  script: defaultScript(),
  writes: [] as string[],
  calls: [] as string[],
  stats: undefined as CouncilStats | undefined,
  cwd: "",
  /** Every spelling of `cwd` a collaborator may produce (see `scrub`). */
  cwdForms: [] as string[],
  synthesisIdx: 0,
  plannerIdx: 0,
};

/**
 * Removes run-to-run and OS noise: wall-clock durations, timestamps, random ids, and the
 * temp project dir in every spelling it can take (raw, realpath'd — macOS /private/var,
 * Windows 8.3 names — forward/back/JSON-escaped separators), with the separators inside
 * a scrubbed path normalised to "/" so the records match on every CI OS.
 */
export function scrub(text: string): string {
  let s = text;
  for (const dir of golden.cwdForms) {
    for (const form of [dir, dir.replace(/\\/g, "/"), dir.replace(/\\/g, "\\\\")]) {
      s = s.split(form).join("<CWD>");
    }
  }
  return s
    .replace(/<CWD>[^\s"'`)]*/g, (path) => path.replace(/\\\\|\\/g, "/"))
    .replace(/\d+\.\ds\b/g, "<s>")
    .replace(/"(durationMs|startMs|startedAt|elapsedMs)":\d+/g, '"$1":<n>')
    .replace(/"timestamp":"[^"]+"/g, '"timestamp":"<t>"')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
}

/** One line per chunk. */
export function toTranscript(chunks: ReadonlyArray<StreamChunk>): string[] {
  return chunks.map((c) => {
    switch (c.type) {
      case "content":
        return `content:${JSON.stringify(scrub(c.content ?? ""))}`;
      case "error":
        return `error:${JSON.stringify(scrub(c.content ?? ""))}`;
      case "council_meta":
        return `meta:${scrub(JSON.stringify(c.councilMeta))}`;
      case "council_info_card":
        return `card:${c.councilInfoCard?.title}:${scrub(JSON.stringify(c.councilInfoCard?.sections ?? []))}`;
      case "council_phase":
        return `phase:${c.councilPhase?.phaseId}:${c.councilPhase?.state}:${scrub(c.councilPhase?.detail ?? "")}`;
      case "council_question": {
        const q = c.councilQuestion;
        const opts = (q?.options ?? []).map((o) => `${o.value}|${o.kind}|${o.label}`).join(" ; ");
        return scrub(
          `question:${q?.phase}:${q?.question}\n  header=${c.content ?? ""}\n  context=${q?.context ?? ""}\n  options=${opts}\n  default=${q?.defaultIndex}`,
        );
      }
      default:
        return c.type;
    }
  });
}

function statsRecord(stats: CouncilStats): Record<string, unknown> {
  return {
    phases: stats.phases.map((p) => p.name),
    bailReason: stats.bailReason ? scrub(JSON.stringify(stats.bailReason)) : undefined,
    escalation: stats.escalation,
    structuredActionItems: stats.structuredActionItems,
    degraded: stats.degraded?.map((d) => `${d.phase}:${d.severity ?? ""}`),
  };
}

export function recordWrite(line: string): void {
  golden.writes.push(scrub(line));
}

export function recordCall(line: string): void {
  golden.calls.push(scrub(line));
}

/** Pins a council record without its clock-dependent fields. */
function recordCouncilRecord(record: CouncilMemoryRecord): void {
  recordWrite(
    `onCouncilRecord:${JSON.stringify({
      topic: record.topic,
      problem: record.spec.problemStatement,
      leaderModel: record.leaderModel,
      participants: record.participants.map((p) => `${p.role}/${p.model}/${p.stance?.name ?? ""}`),
      synthesis: record.synthesis,
      confidence: record.confidence,
      degraded: record.degraded?.map((d) => d.phase),
      panelTierPolicy: record.panelTierPolicy,
      criticIsAuthor: record.criticIsAuthor,
      cost: record.cost?.usd,
      budgetStop: record.budgetStop,
      phases: record.stats?.phases.map((p) => p.name),
    })}`,
  );
}

const next = <T>(queue: T[], idx: number): T => structuredClone(queue[Math.min(idx, queue.length - 1)] as T);

// ── Fakes (module factories) ────────────────────────────────────────────────

type Mod = Record<string, unknown>;

export function fakeStorage(actual: Mod): Mod {
  return {
    ...actual,
    appendSystemMessage: (sid: string, text: string) => recordWrite(`system:${sid}:${text}`),
    logInteraction: (sid: string, type: string, payload: { eventSubtype?: string; data?: unknown }) =>
      recordWrite(`log:${sid}:${type}/${payload?.eventSubtype}:${JSON.stringify(payload?.data ?? null)}`),
  };
}

export function fakeSessions(actual: Mod): Mod {
  return {
    ...actual,
    SessionStore: class {
      setStatus(id: string, status: string) {
        recordWrite(`setStatus:${id}:${status}`);
      }
    },
  };
}

export function fakeIdealTrace(actual: Mod): Mod {
  return {
    ...actual,
    idealTrace: (marker: string, extra?: Record<string, unknown>) =>
      recordCall(`trace:${marker}${extra ? `:${JSON.stringify(extra)}` : ""}`),
  };
}

export function fakeEeBridge(actual: Mod): Mod {
  return {
    ...actual,
    queryExperience: async () => ({ warnings: golden.script.eeWarnings }),
  };
}

export function fakeEeIntercept(actual: Mod): Mod {
  return { ...actual, getDefaultEEClient: () => ({ recall: async () => null }) };
}

export function fakeJudge(actual: Mod): Mod {
  return { ...actual, judgeCouncilOutcome: async () => golden.script.judge };
}

export function fakePhaseOutcome(actual: Mod): Mod {
  return {
    ...actual,
    recordCouncilOutcome: (topic: string, _synthesis: string, verdict: { confidence: number }) =>
      recordWrite(`recordCouncilOutcome:${topic}:${verdict.confidence}`),
  };
}

export function fakePipeline(actual: Mod): Mod {
  return {
    ...actual,
    runPipeline: async () => {
      if (golden.script.pil === "throw") throw new Error("golden: PIL classify failed");
      return golden.script.pil;
    },
  };
}

export function fakeLlmClassify(actual: Mod): Mod {
  return { ...actual, createLlmClassifier: () => async () => null };
}

export function fakeSettings(actual: Mod): Mod {
  return {
    ...actual,
    isCouncilMultiProviderPreferred: () => false,
    isCouncilCostAware: () => false,
    getCouncilLanguage: () => "auto",
    getCouncilExperienceMode: () => golden.script.experienceMode,
    loadMcpServers: () => [],
    loadUserSettings: () => ({ apiKey: undefined, defaultModel: "mock-model", providers: {}, roleModels: {} }),
  };
}

export function fakeFlags(actual: Mod): Mod {
  return {
    ...actual,
    isTaskAwarePanelEnabled: () => golden.script.taskAwarePanel !== undefined,
    isFlowHardGateEnabled: () => golden.script.hardGate,
  };
}

export function fakeLeader(actual: Mod): Mod {
  return {
    ...actual,
    resolveLeaderModelDetailed: async () => structuredClone(golden.script.leader),
    resolveParticipants: async () => structuredClone(golden.script.participants),
    buildCouncilCandidatePool: async () => [
      { model: "mock-a", tier: "balanced", provider: "p1", description: "a" },
      { model: "mock-b", tier: "fast", provider: "p2", description: "b" },
      { model: "mock-c", tier: "balanced", provider: "p3", description: "c" },
    ],
  };
}

export function fakePanelSelect(actual: Mod): Mod {
  return {
    ...actual,
    pinnedMemberModels: () => new Set<string>(),
    // biome-ignore lint/correctness/useYield: the fake decides without streaming
    selectTaskAwarePanel: async function* (opts: { onTierDecision?: (d: unknown) => void }) {
      const pick = golden.script.taskAwarePanel;
      if (pick === "throw") throw new Error("golden: panel pick failed");
      opts.onTierDecision?.({ source: "leader_selection", kept: ["mock-c"], replaced: [] });
      return pick ?? null;
    },
    enforceMemberTierPolicy: (roster: unknown[]) => ({ roster, decision: golden.script.tierDecision }),
  };
}

export function fakeClarifier(actual: Mod): Mod {
  const build = actual.buildSpecFromTopic as (topic: string, ctx?: string) => ClarifiedSpec;
  const spec = (topic: string, ctx?: string) => ({ ...build(topic, ctx), successCriteria: golden.script.criteria });
  return {
    ...actual,
    runClarification: async function* (topic: string, _leader: string, ctx: string, _r: unknown, _l: unknown) {
      recordCall(`runClarification:${topic}`);
      yield { type: "content", content: "[clarify]" } as StreamChunk;
      golden.script.abortInClarify?.abort();
      return spec(topic, ctx);
    },
    // biome-ignore lint/correctness/useYield: the fake infers without streaming
    inferSpecFromTopicOnly: async function* (topic: string, ctx: string) {
      recordCall(`inferSpecFromTopicOnly:${topic}`);
      if (golden.script.inferThrows) throw new Error("golden: inference failed");
      return spec(topic, ctx);
    },
  };
}

export function fakeContext(actual: Mod): Mod {
  return {
    ...actual,
    buildCouncilContext: () => "mock context",
    buildProjectSnapshot: async () => ({ snapshot: "", isEmpty: true }),
  };
}

export function fakeSpendLog(actual: Mod): Mod {
  return { ...actual, historicalUsdPerRound: () => 0.05 };
}

export function fakeDebatePlanner(actual: Mod): Mod {
  return {
    ...actual,
    // biome-ignore lint/correctness/useYield: the fake plans without streaming
    planDebate: async function* () {
      golden.script.abortAfterPlan?.abort();
      return structuredClone(golden.script.debatePlan);
    },
  };
}

interface FakeDebateConfig {
  topic: string;
  participants: CouncilParticipant[];
  debatePlan: DebatePlan;
  costAware?: boolean;
  researchSkipOverride?: boolean;
  leaderNeedsResearch?: boolean;
  autoAcceptEscalation?: boolean;
  externalTopic?: boolean;
  debateLanguage?: string;
  onDegraded?: (s: CouncilDegradedStep) => void;
}

export function fakeDebate(actual: Mod): Mod {
  return {
    ...actual,
    runDebate: async function* (spec: ClarifiedSpec, config: FakeDebateConfig) {
      recordCall(
        `runDebate:${JSON.stringify({
          topic: config.topic,
          problem: spec.problemStatement,
          criteria: spec.successCriteria,
          intent: spec.intentKind,
          participants: config.participants.map((p) => `${p.model}/${p.stance?.name ?? ""}`),
          rounds: config.debatePlan.plannedRounds,
          costAware: config.costAware,
          research: [config.researchSkipOverride, config.leaderNeedsResearch],
          autoAccept: config.autoAcceptEscalation,
          external: config.externalTopic,
          language: config.debateLanguage,
        })}`,
      );
      yield { type: "content", content: "[debate rounds]" } as StreamChunk;
      for (const step of golden.script.debateDegraded) config.onDegraded?.(step);
      const stats = golden.stats;
      if (stats && golden.script.debateUsd > 0) {
        const cost = (stats.cost ??= { usd: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byPhase: {} });
        cost.usd += golden.script.debateUsd;
        cost.inputTokens += 1000;
        cost.cachedInputTokens += 250;
      }
      golden.script.abortAfterDebate?.abort();
      return golden.script.debateState(spec, config.participants);
    },
    // biome-ignore lint/correctness/useYield: the fake decides without streaming
    evaluateResearchNeed: async function* () {
      recordCall("evaluateResearchNeed");
      if (golden.script.researchNeed === "throw") throw new Error("golden: research-need check failed");
      return golden.script.researchNeed;
    },
  };
}

export function fakePlanner(actual: Mod): Mod {
  return {
    ...actual,
    runPlanning: async function* (...args: unknown[]) {
      const [, , participants, , , , , outputStyle, refineContext, planEmphasis, contract, language] = args as [
        unknown,
        unknown,
        CouncilParticipant[],
        unknown,
        unknown,
        unknown,
        unknown,
        string | undefined,
        string | undefined,
        boolean | undefined,
        string | undefined,
        string | undefined,
      ];
      recordCall(
        `runPlanning#${golden.synthesisIdx}:${JSON.stringify({
          participants: participants.length,
          outputStyle,
          refineContext,
          planEmphasis,
          contract,
          language,
        })}`,
      );
      yield { type: "content", content: "[synthesis]" } as StreamChunk;
      const result = next(golden.script.synthesis, golden.synthesisIdx++);
      golden.script.abortAfterSynthesis?.abort();
      return result;
    },
  };
}

export function fakePlanPhase(actual: Mod): Mod {
  return {
    ...actual,
    runPlannerPhase: async function* (args: { cwd: string; topic: string; synthesis: string }) {
      recordCall(`runPlannerPhase:${args.topic}:${JSON.stringify(args.synthesis.split("\n").slice(-1)[0])}`);
      yield { type: "content", content: "[planner]" } as StreamChunk;
      const outcome = next(golden.script.planner, golden.plannerIdx++);
      if (!outcome.ok) return outcome;
      const planPath = await planningArtifact(args.cwd, "PLAN.md");
      const { renderPlanMarkdown } = await import("../plan-artifact.js");
      mkdirSync(dirname(planPath), { recursive: true });
      writeFileSync(planPath, renderPlanMarkdown(args.topic, PLAN_PHASES), "utf8");
      return { ok: true, planPath, phases: PLAN_PHASES };
    },
    runPlanReview: async function* (args: {
      cwd: string;
      degraded?: unknown[];
      criticSeparation?: { onResult?: (r: { criticIsAuthor: boolean }) => void };
    }) {
      recordCall(`runPlanReview:critic=${!!args.criticSeparation}:degraded=${args.degraded?.length ?? 0}`);
      args.criticSeparation?.onResult?.({ criticIsAuthor: true });
      yield { type: "content", content: "[review]" } as StreamChunk;
      const planVerifyPath = await planningArtifact(args.cwd, "PLAN-VERIFY.md");
      writeFileSync(planVerifyPath, "verdict: pass\n", "utf8");
      const r = golden.script.review;
      return {
        verdict: r.verdict,
        concerns: [...r.concerns],
        reviewPath: await planningArtifact(args.cwd, "PLAN-REVIEW.md"),
        planVerified: r.verdict === "approve",
        planVerifyPath,
        ...(r.degraded ? { degraded: r.degraded } : {}),
      };
    },
  };
}

export function fakePlanExecution(actual: Mod): Mod {
  return {
    ...actual,
    runPlanExecution: async function* (args: {
      planPath: string;
      processMessage: (m: string) => AsyncIterable<unknown>;
    }) {
      recordCall(`runPlanExecution:${args.planPath}`);
      for await (const _ of args.processMessage("execute phase P0")) {
        // drained: the phase turn's own chunks are not the council's
      }
      yield { type: "content", content: "[execution]" } as StreamChunk;
      if (golden.script.execution instanceof Error) throw golden.script.execution;
      return { completed: ["P0"], haltedAt: null, reason: "plan complete" };
    },
  };
}

export function fakeDecisionsLock(actual: Mod): Mod {
  return {
    ...actual,
    writeDecisionsLock: async (args: { runId: string; runDir: string; leader: { modelId: string } }) => {
      recordWrite(`writeDecisionsLock:${args.runId}:${args.runDir}:${args.leader.modelId}`);
      return true;
    },
  };
}

// ── Runner ──────────────────────────────────────────────────────────────────

export interface RunGoldenOptions {
  topic?: string;
  /** Omit for the default session id; pass `null` for a sessionless council. */
  sessionId?: string | null;
  /** Answers council questions in order; the last answer repeats. */
  answers?: string[];
  /** The askcard UI rendered every question+answer pair (no echo). */
  answeredByCard?: boolean;
  signal?: AbortController;
  /** Abort `signal` from inside onPostDebateAction (cancel-before-persistence). */
  abortOnPostDebateAction?: boolean;
  /** Merged over the default RunCouncilOptions. */
  options?: Record<string, unknown>;
}

/** Runs ONE council through the scripted fakes and returns its golden record. */
export async function runGolden(script: GoldenScript, opts: RunGoldenOptions = {}): Promise<GoldenRecord> {
  golden.script = script;
  golden.writes = [];
  golden.calls = [];
  golden.synthesisIdx = 0;
  golden.plannerIdx = 0;
  golden.cwd = mkdtempSync(join(tmpdir(), "council-golden-"));
  golden.cwdForms = [...new Set([golden.cwd, realpathSync(golden.cwd), realpathSync.native(golden.cwd)])].sort(
    (a, b) => b.length - a.length,
  );
  const stats: CouncilStats = { calls: 0, startMs: Date.now(), phases: [] };
  golden.stats = stats;
  const answers = opts.answers ?? ["save_exit"];
  let answerIdx = 0;
  const respondToQuestion = Object.assign(
    async (id: string) => {
      const a = answers[Math.min(answerIdx, answers.length - 1)] ?? "";
      answerIdx++;
      recordCall(`respondToQuestion:${id}->${a}`);
      return a;
    },
    opts.answeredByCard ? { wasAnsweredByCard: () => true } : {},
  );
  const postDebateActions: string[] = [];
  const processMessageFn = async function* (message: string): AsyncGenerator<StreamChunk, void, unknown> {
    recordCall(`processMessage:${message}`);
    yield { type: "content", content: "phase turn output" };
  };
  try {
    const { runCouncil } = await import("../index.js");
    const llm = {
      councilStats: stats,
      generate: async () => {
        throw new Error("golden: unexpected generate call");
      },
      research: async () => "",
      debate: async () => ({ text: "", toolCalls: [] }),
    };
    const gen = runCouncil(
      opts.topic ?? "Should we use gRPC internally?",
      "mock-model",
      [],
      opts.sessionId === null ? undefined : (opts.sessionId ?? "sess-golden"),
      llm as never,
      respondToQuestion as never,
      async () => true,
      processMessageFn,
      {
        skipClarification: true,
        skipResearch: true,
        autoApprovePreflight: true,
        suppressPreDebateCards: true,
        cwd: golden.cwd,
        councilStats: stats,
        signal: opts.signal?.signal,
        onPostDebateAction: (a: string) => {
          postDebateActions.push(a);
          if (opts.abortOnPostDebateAction) opts.signal?.abort();
        },
        onCouncilRecord: async (r: CouncilMemoryRecord) => recordCouncilRecord(r),
        ...opts.options,
      },
    );
    const chunks: StreamChunk[] = [];
    let step = await gen.next();
    while (!step.done) {
      chunks.push(step.value);
      step = await gen.next();
    }
    // The judge runs fire-and-forget after the persist step; let it settle.
    await new Promise((r) => setTimeout(r, 0));
    recordWrite(`flow:planVerifyExists=${existsSync(await planningArtifact(golden.cwd, "PLAN-VERIFY.md"))}`);
    return {
      transcript: toTranscript(chunks),
      stats: statsRecord(stats),
      ret: step.value === null ? null : scrub(step.value),
      postDebateActions,
      writes: [...golden.writes],
      calls: [...golden.calls],
    };
  } finally {
    rmSync(golden.cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
