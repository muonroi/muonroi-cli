/**
 * Golden-record helper for `runLoopDriver` (product-loop/loop-driver.ts).
 *
 * Drives a REAL `runLoopDriver` with every collaborator that talks to a model,
 * the network, the session DB, the EE brain or the filesystem replaced by a
 * scripted fake, and reduces what the run produced to a stable record:
 *   - `chunks`: the yielded StreamChunks in order, one line each;
 *   - `result`: the generator's return value, or `THREW <message>`;
 *   - `calls`: what the run handed its collaborators, in order — artifact
 *     writes (section bodies), audit rows (subtype + data + columns),
 *     phase-budget calls, debate/preflight/LLM/gate arguments, workflow
 *     events, hierarchy/tasks writes and the first line of every
 *     `console.error`.
 *
 * `Date` is faked (fixed clock, never advances) so timestamps and elapsed
 * times are stable; the gather drain's setImmediate/setTimeout stay real.
 *
 * The split of loop-driver.ts moves this code between modules; these records
 * must stay byte-identical across every move commit.
 *
 * Test files wire the fakes with
 * `vi.mock(path, async (o) => (await import("./loop-driver-golden.js")).fakeX(await o()))`.
 * This module therefore imports only types and node builtins statically.
 */

import * as path from "node:path";
import { vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import type { DriverContext, DriverResult } from "../loop-driver.js";

/** One scripted runDebate attempt. */
export interface DebateAttempt {
  /** council_message speakers to yield (each also preceded by a suppressed content chunk). */
  messages?: string[];
  throws?: string;
  state?: Record<string, unknown>;
}

export interface LdScript {
  leader: string;
  participants: Array<{ role: string; model: string }>;
  multiProvider: boolean;
  tierPolicy: "none" | "decision" | "throw";
  pinned: string[];
  /** Successive readDebateCheckpoint results (setup, research start, each debate catch); null when exhausted. */
  checkpoints: Array<{ roundCount: number } | null>;
  inputs: null | { conversationContext: string; criteria: string[] };
  discovery: { hasProject: boolean; prefilled: Array<[string, string]> };
  audit: { hasProject: boolean; testFramework?: string; hasCoverageConfig?: boolean };
  prior: { runs: number; digest?: string };
  contextDocThrows: boolean;
  gather: {
    emit?: string[];
    tailEmit?: string[];
    throws?: string;
    fields: number;
    unanswered: number;
    criteria: string[];
  };
  projectCtx: boolean;
  ecosystem: "off" | "on" | "throw";
  /** Models that have native web research. */
  webNative: string[];
  /** Web-capable models getWebResearchModel can pick, with their tier. */
  webModels: Array<{ id: string; tier: string }>;
  premium: string[];
  bb: { trace: boolean; infer: boolean | "throw"; context: "block" | "empty" | "throw" };
  debate: DebateAttempt[];
  councilStats: boolean;
  budgetStop?: string;
  researchDocThrows: boolean;
  assumptions: number | "throw";
  gate: { proceed: boolean; action?: "narrow" | "council"; undebated: number[] };
  layout: "none" | "conv" | "throw";
  /** Successive llm.generate results: a completion, or `THROW:<msg>`. */
  synthesis: string[];
  specLayout: "ok" | "mismatch" | "throw";
  hierarchyThrows: boolean;
  tasksThrows: boolean;
  preflight: { approve: boolean; chunks?: string[] };
  /** Phase names whose recordPhaseEnd returns a spend warning. */
  phaseWarn: string[];
  auditSinkThrows: boolean;
  debateRetriesEnv?: string;
}

export const SPEC_JSON = JSON.stringify({
  idea: "Golden idea",
  persona: "builders",
  mvp: ["first feature", "second feature"],
  phase2: ["later"],
  architecture: "modular monolith",
  ioContract: "cli",
  folderStructure: "src/",
  sprintEstimate: 3,
  costEstimate: 12,
});

export function defaultScript(): LdScript {
  return {
    leader: "m-leader",
    participants: [
      { role: "implement", model: "m-a" },
      { role: "verify", model: "m-b" },
    ],
    multiProvider: false,
    tierPolicy: "none",
    pinned: [],
    checkpoints: [],
    inputs: null,
    discovery: { hasProject: false, prefilled: [] },
    audit: { hasProject: false },
    prior: { runs: 0 },
    contextDocThrows: false,
    gather: { fields: 6, unanswered: 0, criteria: ["c-one", "c-two", "c-three"] },
    projectCtx: false,
    ecosystem: "off",
    webNative: ["m-a"],
    webModels: [],
    premium: [],
    bb: { trace: false, infer: false, context: "empty" },
    debate: [{ messages: ["Researcher", "Skeptic"], state: {} }],
    councilStats: false,
    researchDocThrows: false,
    assumptions: 0,
    gate: { proceed: true, undebated: [] },
    layout: "none",
    synthesis: [SPEC_JSON],
    specLayout: "ok",
    hierarchyThrows: false,
    tasksThrows: false,
    preflight: { approve: true, chunks: ["preflight brief"] },
    phaseWarn: [],
    auditSinkThrows: false,
  };
}

/** Shared state the fakes read (script) and write (calls). Reset by `runGolden`. */
export const golden: { script: LdScript; calls: string[]; debateCursor: number; synthCursor: number } = {
  script: defaultScript(),
  calls: [],
  debateCursor: 0,
  synthCursor: 0,
};

const rec = (s: string) => golden.calls.push(s);
const j = (v: unknown) =>
  JSON.stringify(v, (_k, val) => {
    if (val instanceof Map) return { __map: [...val.entries()] };
    if (val instanceof Set) return { __set: [...val] };
    return val;
  });

// ── Fakes ────────────────────────────────────────────────────────────────────

export function fakeLeader(orig: Record<string, unknown>) {
  return {
    ...orig,
    resolveLeaderModelDetailed: async (sessionModelId: string) => {
      rec(`resolveLeader session=${sessionModelId}`);
      return { modelId: golden.script.leader, source: "session" };
    },
    resolveParticipants: async (sessionModelId: string, multi: boolean) => {
      rec(`resolveParticipants session=${sessionModelId} multi=${multi}`);
      return golden.script.participants.map((p) => ({ ...p }));
    },
    buildCouncilCandidatePool: async (roster: unknown[]) => {
      rec(`candidatePool n=${roster.length}`);
      return ["pool"];
    },
  };
}

export function fakePanelSelect(orig: Record<string, unknown>) {
  return {
    ...orig,
    pinnedMemberModels: () => new Set(golden.script.pinned),
    enforceMemberTierPolicy: (roster: Array<{ role: string; model: string }>, pool: unknown, opts: unknown) => {
      rec(`tierPolicy roster=${j(roster)} pool=${j(pool)} opts=${j(opts)}`);
      if (golden.script.tierPolicy === "throw") throw new Error("tier policy exploded");
      if (golden.script.tierPolicy === "none") return { roster, decision: undefined };
      return {
        roster: roster.map((p) => ({ ...p, model: `${p.model}-cheap` })),
        decision: {
          source: "default_roster",
          flagshipMembers: [],
          excludedFlagship: [{ model: "m-flagship", basis: "tier" }],
        },
      };
    },
  };
}

export function fakeSettings(orig: Record<string, unknown>) {
  return { ...orig, isCouncilMultiProviderPreferred: () => golden.script.multiProvider };
}

export function fakeCheckpoint(orig: Record<string, unknown>) {
  return {
    ...orig,
    readDebateCheckpoint: async () => {
      const next = golden.script.checkpoints.shift() ?? null;
      rec(`readDebateCheckpoint -> ${next ? next.roundCount : "null"}`);
      return next ? { version: 1, roundCount: next.roundCount } : null;
    },
    readDebateInputs: async () => {
      const i = golden.script.inputs;
      rec(`readDebateInputs -> ${i ? "present" : "null"}`);
      if (!i) return null;
      return {
        version: 1,
        problemStatement: "restored problem",
        clarifiedSpec: specWith(i.criteria, 0),
        conversationContext: i.conversationContext,
        savedAt: "x",
      };
    },
    writeDebateInputs: async (_dir: string, inputs: Record<string, unknown>) => {
      rec(`writeDebateInputs ${j(inputs)}`);
    },
    deleteDebateInputs: async () => {
      rec("deleteDebateInputs");
    },
  };
}

function specWith(criteria: string[], unanswered: number) {
  const ids = ["persona", "core-features", "non-functional", "tech-constraints", "success-metric", "cost-tolerance"];
  const resolved: Record<string, string> = {};
  ids.forEach((id, i) => {
    resolved[id] = i < ids.length - unanswered ? "answered" : "skipped";
  });
  return {
    problemStatement: "Golden idea",
    constraints: [],
    successCriteria: [...criteria],
    scope: "",
    rawQA: [
      { id: "persona", question: "Who?", answer: "builders" },
      { id: "core-features", question: "What?", answer: "things" },
    ],
    resolved,
  };
}

export function fakeGather(orig: Record<string, unknown>) {
  return {
    ...orig,
    runGatherPhase: async (
      _flowDir: string,
      _runId: string,
      idea: string,
      _llm: unknown,
      sessionModelId: string,
      io: { emit: (c: StreamChunk) => void; respondToQuestion: unknown },
    ) => {
      rec(`runGatherPhase idea=${idea} session=${sessionModelId} respond=${typeof io.respondToQuestion}`);
      for (const q of golden.script.gather.emit ?? []) {
        io.emit({
          type: "council_question",
          content: q,
          councilQuestion: { questionId: q, phase: "clarify", question: q, isRequired: true, options: [] },
        } as StreamChunk);
        await new Promise<void>((r) => setTimeout(r, 2));
      }
      // Emitted with no pause before the phase settles: drained by the final flush.
      for (const q of golden.script.gather.tailEmit ?? []) {
        io.emit({ type: "content", content: `tail ${q}` } as StreamChunk);
      }
      if (golden.script.gather.throws) throw new Error(golden.script.gather.throws);
      const context: Record<string, string> = {};
      for (let i = 0; i < golden.script.gather.fields; i++) context[`f${i}`] = `v${i}`;
      return { context, marker: "project-context" };
    },
    clarifiedSpecFromContext: (pc: { marker?: string }) => {
      rec(`clarifiedSpecFromContext ${pc.marker}`);
      return specWith(golden.script.gather.criteria, golden.script.gather.unanswered);
    },
  };
}

export function fakeDiscover(orig: Record<string, unknown>) {
  return {
    ...orig,
    discoverProject: async (cwd: string | undefined) => {
      rec(`discoverProject cwd=${cwd}`);
      const d = golden.script.discovery;
      return {
        hasProject: d.hasProject,
        prefilled: new Map(d.prefilled),
        evidence: d.prefilled.map(([dim, value]) => ({ dim, source: "package.json", value })),
        notes: [],
      };
    },
  };
}

export function fakeRepoAudit(orig: Record<string, unknown>) {
  return {
    ...orig,
    auditRepo: async (cwd: string | undefined) => {
      rec(`auditRepo cwd=${cwd}`);
      const a = golden.script.audit;
      return {
        hasProject: a.hasProject,
        mode: a.hasProject ? "upgrade-existing" : "greenfield",
        topLevelDirs: a.hasProject ? ["src", "tests"] : [],
        srcFileCount: a.hasProject ? 12 : 0,
        testFileCount: a.hasProject ? 4 : 0,
        testFramework: a.testFramework,
        hasCoverageConfig: a.hasCoverageConfig ?? false,
        hasDocs: a.hasProject,
        packageMeta: a.hasProject ? { name: "golden-pkg", version: "1.0.0" } : undefined,
        readmeExcerpt: a.hasProject ? "Golden readme" : undefined,
        recentCommits: [],
      };
    },
  };
}

export function fakeCrossRunMemory(orig: Record<string, unknown>) {
  return {
    ...orig,
    buildPriorContext: async (opts: Record<string, unknown>) => {
      rec(`buildPriorContext idea=${opts.idea} leader=${opts.leaderModelId} optOut=${opts.optOut}`);
      const p = golden.script.prior;
      return { runs: Array.from({ length: p.runs }, (_, i) => ({ runId: `prior-${i}` })), digest: p.digest ?? "" };
    },
  };
}

export function fakeRunArtifacts(orig: Record<string, unknown>) {
  return {
    ...orig,
    writeContextDoc: async (_flowDir: string, runId: string, content: string) => {
      rec(`writeContextDoc run=${runId} ${j(content)}`);
      if (golden.script.contextDocThrows) throw new Error("context.md disk full");
    },
    writeResearchDoc: async (_flowDir: string, runId: string, doc: unknown) => {
      rec(`writeResearchDoc run=${runId} ${j(doc)}`);
      if (golden.script.researchDocThrows) throw new Error("research.md disk full");
    },
    writeSpecLayoutCheck: async (_flowDir: string, runId: string, result: unknown) => {
      rec(`writeSpecLayoutCheck run=${runId} ${j(result)}`);
      return true;
    },
  };
}

/** In-memory artifact store: reads see earlier writes of the same run. */
const artifacts = new Map<string, { preamble: string; sections: Map<string, string> }>();

export function fakeArtifactIo(orig: Record<string, unknown>) {
  return {
    ...orig,
    readArtifact: async (_dir: string, name: string) => {
      const a = artifacts.get(name);
      return a ? { preamble: a.preamble, sections: new Map(a.sections) } : null;
    },
    writeArtifact: async (_dir: string, name: string, content: { preamble: string; sections: Map<string, string> }) => {
      rec(`writeArtifact ${name} ${j([...content.sections.entries()])}`);
      artifacts.set(name, { preamble: content.preamble, sections: new Map(content.sections) });
    },
  };
}

export function fakeDiscoveryPersistence(orig: Record<string, unknown>) {
  return {
    ...orig,
    readProjectContext: async (_flowDir: string, runId: string) => {
      rec(`readProjectContext run=${runId} -> ${golden.script.projectCtx ? "present" : "null"}`);
      return golden.script.projectCtx ? { marker: "pc" } : null;
    },
  };
}

export function fakeContextFormat(orig: Record<string, unknown>) {
  return { ...orig, formatProjectContextForPrompt: (pc: { marker: string }) => `formatted(${pc.marker})` };
}

export function fakeEcosystem(orig: Record<string, unknown>) {
  return {
    ...orig,
    shouldApplyEcosystemBias: (opts: { cwd?: string }) => {
      rec(`shouldApplyEcosystemBias cwdIsProcessCwd=${opts.cwd === process.cwd()}`);
      if (golden.script.ecosystem === "throw") throw new Error("ecosystem probe exploded");
      return golden.script.ecosystem === "on";
    },
    buildEcosystemResearchSeed: () => ({
      researcherLens: "eco researcher lens",
      architectLens: "eco architect lens",
      skepticLens: "eco skeptic lens",
    }),
  };
}

export function fakeRegistry(orig: Record<string, unknown>) {
  return {
    ...orig,
    modelHasNativeWebResearch: (id: string) => golden.script.webNative.includes(id),
    getModelInfo: (id: string) => ({ id, tier: golden.script.premium.includes(id) ? "premium" : "balanced" }),
    getWebResearchModel: (reachable?: ReadonlySet<string>) => {
      rec(`getWebResearchModel reachable=${j([...(reachable ?? [])].sort())}`);
      return golden.script.webModels.find((m) => reachable?.has(m.id));
    },
  };
}

export function fakeBB(orig: Record<string, unknown>) {
  return {
    ...orig,
    inferBBFromPrompt: async (prompt: string) => {
      rec(`inferBBFromPrompt ${prompt}`);
      if (golden.script.bb.infer === "throw") throw new Error("bb infer exploded");
      return golden.script.bb.infer;
    },
    fetchBBContext: async (prompt: string) => {
      rec(`fetchBBContext ${prompt}`);
      if (golden.script.bb.context === "throw") throw new Error("bb context exploded");
      return { marker: golden.script.bb.context };
    },
    renderBBContextBlock: (c: { marker: string }) => (c.marker === "block" ? "## BB context block" : ""),
  };
}

export function fakeIntercept(orig: Record<string, unknown>) {
  return { ...orig, getDefaultEEClient: () => ({ marker: "ee-client" }) };
}

export function fakeStanceRecall(orig: Record<string, unknown>) {
  return {
    ...orig,
    makeStanceRecall: (client: { marker: string }, opts: unknown) => {
      rec(`makeStanceRecall client=${client.marker} opts=${j(opts)}`);
      return "stance-recall-fn";
    },
  };
}

export function fakeDebate(orig: Record<string, unknown>) {
  return {
    ...orig,
    runDebate: (spec: { successCriteria?: string[] }, opts: Record<string, unknown>, llm: unknown) => {
      const attempt = golden.script.debate[Math.min(golden.debateCursor, golden.script.debate.length - 1)] ?? {};
      golden.debateCursor++;
      const { stanceRecall, budget, resumeCheckpoint, runIsolatedTask, ...rest } = opts;
      rec(
        `runDebate criteria=${j(spec.successCriteria)} opts=${j(rest)} stanceRecall=${stanceRecall} budget=${
          budget ? "set" : "-"
        } resume=${resumeCheckpoint ? (resumeCheckpoint as { roundCount: number }).roundCount : "-"} isolated=${typeof runIsolatedTask} llm=${llm ? "ctx" : "-"}`,
      );
      return (async function* () {
        for (const speaker of attempt.messages ?? []) {
          yield { type: "content", content: `${speaker} raw monologue` } as StreamChunk;
          yield {
            type: "council_message",
            councilMessage: {
              kind: "opening",
              speaker: { role: speaker.toLowerCase(), model: `model-of-${speaker}` },
              text: `${speaker} says ${"x".repeat(5)}`,
              round: 1,
              durationMs: 42,
              toolCalls: [{ name: "grep" }],
            },
          } as unknown as StreamChunk;
        }
        yield { type: "council_status", councilStatus: { statusId: "s1", state: "start", label: "debating" } } as never;
        if (attempt.throws) throw new Error(attempt.throws);
        return {
          roundCount: 2,
          runningSummary: "Golden running summary",
          researchFindings: "Golden findings",
          active: [{ position: "Researcher final" }, { position: "Cost final" }],
          finalStanceRows: [{ criterion: "c-one" }],
          ...attempt.state,
        };
      })();
    },
  };
}

export function fakeCost(orig: Record<string, unknown>) {
  return {
    ...orig,
    snapshotCouncilCost: () => ({ usd: 1 }),
    councilCostDelta: () => ({ usd: 0.5 }),
    createCouncilBudgetGuard: () => ({ marker: "budget", stop: () => golden.script.budgetStop }),
  };
}

export function fakeWorkflowEvent(orig: Record<string, unknown>) {
  return {
    ...orig,
    fireAndForgetWorkflowEvent: (payload: unknown) => {
      rec(`workflowEvent ${j(payload)}`);
    },
  };
}

export function fakeAssumptions(orig: Record<string, unknown>) {
  return {
    ...orig,
    extractAssumptionsFromDebate: async (opts: { leaderModelId: string; phase: string; debateState: unknown }) => {
      rec(
        `extractAssumptions leader=${opts.leaderModelId} phase=${opts.phase} state=${opts.debateState ? "set" : "-"}`,
      );
      const a = golden.script.assumptions;
      if (a === "throw") throw new Error("assumption extract exploded");
      return Array.from({ length: a }, (_, i) => ({ id: `a${i}` }));
    },
    mergeAssumptions: async (_flowDir: string, runId: string, list: unknown[]) => {
      rec(`mergeAssumptions run=${runId} n=${list.length}`);
      return { assumptions: list };
    },
    renderLedgerSummary: (ledger: { assumptions: unknown[] }) => `ledger of ${ledger.assumptions.length}`,
  };
}

export function fakeGate(orig: Record<string, unknown>) {
  return {
    ...orig,
    enforceUndebatedCriteriaGate: async function* (opts: {
      runDir: string;
      respondToQuestion: unknown;
      stanceRows?: unknown[];
      audit?: (d: Record<string, unknown>) => void;
    }) {
      rec(`gate stanceRows=${j(opts.stanceRows)} respond=${typeof opts.respondToQuestion}`);
      opts.audit?.({ decision: "probe" });
      yield { type: "content", content: "gate card" } as StreamChunk;
      const g = golden.script.gate;
      return {
        proceed: g.proceed,
        source: "human",
        action: g.action,
        undebated: g.undebated.map((index) => ({ index, criterion: `criterion #${index}` })),
      };
    },
  };
}

export function fakeLayout(orig: Record<string, unknown>) {
  return {
    ...orig,
    scanLayoutConvention: async (cwd: string | undefined) => {
      rec(`scanLayoutConvention cwd=${cwd}`);
      if (golden.script.layout === "throw") throw new Error("layout scan exploded");
      return golden.script.layout === "conv" ? { marker: "conv" } : null;
    },
    formatLayoutConvention: (c: { marker: string }) => `LAYOUT(${c.marker})`,
  };
}

export function fakeSpecLayout(orig: Record<string, unknown>) {
  return {
    ...orig,
    checkSpecLayout: (folderStructure: string, convention: unknown) => {
      rec(`checkSpecLayout folder=${folderStructure} conv=${j(convention)}`);
      if (golden.script.specLayout === "throw") throw new Error("spec layout exploded");
      return {
        status: golden.script.specLayout,
        findings: golden.script.specLayout === "mismatch" ? ["finding one"] : [],
      };
    },
  };
}

export function fakeHierarchy(orig: Record<string, unknown>) {
  return {
    ...orig,
    ensureRunScoped: async (_flowDir: string, input: unknown, nowIso: string) => {
      rec(`ensureRunScoped ${j(input)} now=${nowIso}`);
      if (golden.script.hierarchyThrows) throw new Error("hierarchy exploded");
      return { milestoneId: "m1", phaseId: "p1" };
    },
  };
}

export function fakeTypedArtifacts(orig: Record<string, unknown>) {
  return {
    ...orig,
    writeTasks: async (_flowDir: string, runId: string, tasks: Array<{ title?: string; sprint?: number }>) => {
      rec(`writeTasks run=${runId} ${j(tasks.map((t) => [t.title, t.sprint]))}`);
      if (golden.script.tasksThrows) throw new Error("tasks exploded");
    },
  };
}

export function fakePreflight(orig: Record<string, unknown>) {
  return {
    ...orig,
    runPreflight: async function* (
      spec: { successCriteria?: string[] },
      participants: unknown,
      hasFindings: boolean,
      respond: unknown,
    ) {
      rec(
        `runPreflight criteria=${j(spec.successCriteria)} participants=${j(participants)} findings=${hasFindings} respond=${typeof respond}`,
      );
      for (const c of golden.script.preflight.chunks ?? []) yield { type: "content", content: c } as StreamChunk;
      return golden.script.preflight.approve;
    },
  };
}

export function fakePhaseBudget(orig: Record<string, unknown>) {
  return {
    ...orig,
    recordPhaseStart: async (opts: { runId: string; phase: string; sessionId?: string }) => {
      rec(`recordPhaseStart run=${opts.runId} phase=${opts.phase} session=${opts.sessionId}`);
      return { phase: opts.phase, marker: true };
    },
    recordPhaseEnd: async (opts: { runId: string; marker: { phase: string } }) => {
      rec(`recordPhaseEnd run=${opts.runId} marker=${opts.marker.phase}`);
      return golden.script.phaseWarn.includes(opts.marker.phase) ? `${opts.marker.phase} over budget` : null;
    },
  };
}

export function fakeInteractionSink(orig: Record<string, unknown>) {
  return {
    ...orig,
    logRunInteraction: (sid: unknown, source: string, row: Record<string, unknown>) => {
      rec(`audit ${source} sid=${j(sid)} ${j(row)}`);
      if (golden.script.auditSinkThrows) throw new Error("db locked");
    },
  };
}

// ── Driver ───────────────────────────────────────────────────────────────────

export interface GoldenRecord {
  chunks: string[];
  result: string;
  calls: string[];
  intentTrace?: string;
}

export const FLOW_DIR = path.join("golden-flow");
const RUN_ID = "golden-run";

function normalize(s: string): string {
  const runDir = path.join(FLOW_DIR, "runs", RUN_ID);
  return s.split(JSON.stringify(runDir).slice(1, -1)).join("<runDir>").split(runDir).join("<runDir>");
}

function chunkLine(c: StreamChunk): string {
  const { type, ...rest } = c as unknown as { type: string } & Record<string, unknown>;
  return normalize(`${type} ${j(rest)}`);
}

/** Run `runLoopDriver` once against `script`; returns the normalized record. */
export async function runGolden(
  script: LdScript,
  over: Partial<DriverContext> & { intentTrace?: Record<string, unknown> | null } = {},
): Promise<GoldenRecord> {
  golden.script = script;
  golden.calls = [];
  golden.debateCursor = 0;
  golden.synthCursor = 0;
  artifacts.clear();
  const prevRetries = process.env.MUONROI_DEBATE_RESUME_RETRIES;
  if (script.debateRetriesEnv === undefined) delete process.env.MUONROI_DEBATE_RESUME_RETRIES;
  else process.env.MUONROI_DEBATE_RESUME_RETRIES = script.debateRetriesEnv;

  const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    const first = String(args[0] ?? "").split("\n")[0];
    rec(`console.error ${normalize(first)}`);
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));

  const { intentTrace, ...ctxOver } = over;
  const ctx: DriverContext = {
    runId: RUN_ID,
    flowDir: FLOW_DIR,
    idea: "Golden idea",
    sessionModelId: "m-session",
    cwd: "golden-cwd",
    sessionId: "golden-session",
    llm: {
      generate: async (modelId: string, system: string, prompt: string) => {
        rec(`llm.generate model=${modelId} system=${j(system)} prompt=${j(prompt)}`);
        const r = script.synthesis[Math.min(golden.synthCursor, script.synthesis.length - 1)] ?? "";
        golden.synthCursor++;
        if (r.startsWith("THROW:")) throw new Error(r.slice(6));
        return r;
      },
      research: async () => "",
      ...(script.councilStats ? { councilStats: { marker: "stats" } } : {}),
    } as unknown as DriverContext["llm"],
    flags: { maxCost: 10, maxSprints: 4, doneThreshold: 0.8 },
    respondToQuestion: (async () => "answer") as unknown as DriverContext["respondToQuestion"],
    respondToPreflight: (async () => true) as unknown as DriverContext["respondToPreflight"],
    runIsolatedTask: (async () => ({ success: true, output: "" })) as unknown as DriverContext["runIsolatedTask"],
    _intentTrace: (intentTrace === undefined
      ? { targetFramework: undefined }
      : intentTrace) as DriverContext["_intentTrace"],
    ...ctxOver,
  };

  const chunks: string[] = [];
  let result: string;
  try {
    const { runLoopDriver } = await import("../loop-driver.js");
    const gen = runLoopDriver(ctx);
    while (true) {
      const { value, done } = await gen.next();
      if (done) {
        result = j(value as DriverResult);
        break;
      }
      chunks.push(chunkLine(value as StreamChunk));
    }
  } catch (err) {
    result = `THREW ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    vi.useRealTimers();
    errSpy.mockRestore();
    if (prevRetries === undefined) delete process.env.MUONROI_DEBATE_RESUME_RETRIES;
    else process.env.MUONROI_DEBATE_RESUME_RETRIES = prevRetries;
  }
  return {
    chunks,
    result: normalize(result),
    calls: golden.calls.map(normalize),
    ...(ctx._intentTrace ? { intentTrace: j(ctx._intentTrace) } : {}),
  };
}
