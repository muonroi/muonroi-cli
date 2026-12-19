/**
 * Golden-record helper for `runProductLoop` (product-loop/index.ts).
 *
 * Drives a REAL `runProductLoop` against a temp flow directory with every
 * collaborator that talks to a model, the network, the session DB, a chat
 * provider or the sprint engine replaced by a scripted fake, and reduces what
 * the run produced to a stable, comparable record:
 *   - `chunks`: the yielded StreamChunks, one line each (paths / run ids / ISO
 *     timestamps scrubbed);
 *   - `result`: the generator's return value;
 *   - `manifests`: every run's manifest after the run (verdict, aborted, doneAt
 *     presence) and its pr.md when one was written;
 *   - `events`: the agent-runtime events the run emitted (route-decision,
 *     sprint-plan-committed, run-finished), `ts` dropped;
 *   - `calls`: what the run handed its collaborators, in order.
 *
 * The split of product-loop/index.ts moves this code between modules; these
 * records must stay byte-identical across every move commit.
 *
 * Test files wire the fakes with
 * `vi.mock(path, async (o) => (await import("./product-loop-golden.js")).fakeX(await o()))`.
 * This module therefore imports only types and node builtins statically; the
 * real modules it seeds runs with are imported lazily inside the functions.
 */

import { promises as fs, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamChunk } from "../../types/index.js";
import type { DriverResult } from "../loop-driver.js";
import type { IterationState } from "../types.js";

/** One scripted sprint: chunks to yield, then a halt chunk, a throw, or a returned iteration. */
export interface SprintStep {
  chunks?: string[];
  halt?: string;
  throws?: string;
  iter?: Partial<IterationState>;
}

export interface PhaseArgs {
  sprintRunner: (c: unknown) => AsyncGenerator<unknown, IterationState, unknown>;
  awaitCustomerVerdict: (a: {
    flowDir: string;
    runId: string;
    phaseId: string;
    sprintN: number;
    reviewSummary: string;
  }) => Promise<{ verdict: string; feedback?: string }>;
  leader: { generate: (a: { system: string; prompt: string; maxTokens: number }) => Promise<unknown> };
  [k: string]: unknown;
}

export interface PlScript {
  sprints: SprintStep[];
  /** `roadmapSpec`: body of roadmap.md's "Product Specification" section, written by the driver. */
  driver: { chunks?: string[]; throws?: string; result?: DriverResult; roadmapSpec?: string };
  projectContext: unknown | null;
  /** Phase orchestrator body; default: no phases, `{ pass: true }`. */
  phases?: (a: PhaseArgs) => AsyncGenerator<unknown, { pass: boolean; reason?: string }, unknown>;
  backlog: { existing?: boolean; buildThrows?: string };
  plan: { existing?: boolean; planThrows?: string; sprints?: number; activeThrows?: boolean };
  polish: { notes: string[] } | { throws: string };
  existingProject: "greenfield" | "existing" | "throw";
  channel: boolean;
  flowNative: boolean;
  maintain: {
    status: string;
    failureReason?: string;
    buildPrThrows?: string;
    gh?: { ok: boolean; url?: string; reason?: string };
  };
  checkpoint: null | { roundCount: number };
  undebatedProceed: boolean;
  answers: Record<string, string | null>;
  preflight: boolean;
  transcript: string;
}

export function defaultScript(): PlScript {
  return {
    sprints: [{ iter: { stage: "shipped", lastVerifyResult: "PASS", scoreAfter: 0.95, criteriaMet: 2 } }],
    driver: { chunks: ["driver: scoping"], result: { runId: "x", stage: "approved", success: true } },
    projectContext: null,
    backlog: {},
    plan: { sprints: 2 },
    polish: { notes: [] },
    existingProject: "greenfield",
    channel: true,
    flowNative: false,
    maintain: { status: "done", gh: { ok: true, url: "https://example.invalid/pr/1" } },
    checkpoint: null,
    undebatedProceed: true,
    answers: {},
    preflight: true,
    transcript: "",
  };
}

export function iterAt(sprintN: number, over: Partial<IterationState> = {}): IterationState {
  return {
    sprintN,
    stage: "verified",
    scoreBefore: 0,
    scoreAfter: 0.5,
    criteriaMet: 1,
    criteriaPartial: 0,
    criteriaUnmet: 1,
    costUsd: 0,
    lastVerifyResult: "FAIL",
    ...over,
  };
}

/** Shared state the fakes read (script) and write (calls). Reset by `runGolden`. */
export const golden: { script: PlScript; calls: string[]; sprintCursor: number } = {
  script: defaultScript(),
  calls: [],
  sprintCursor: 0,
};

/** Append one line to the record's `calls` (scenario scripts use it too). */
export const rec = (s: string) => golden.calls.push(s);
const j = (v: unknown) => JSON.stringify(v);

// ── Fakes ────────────────────────────────────────────────────────────────────

async function* scriptedSprint(args: {
  sprintN: number;
  history?: unknown[];
  carryOver?: { focus: string };
  phaseScope?: unknown;
}): AsyncGenerator<StreamChunk, IterationState, unknown> {
  rec(
    `sprint n=${args.sprintN} hist=${args.history?.length ?? 0} carry=${args.carryOver?.focus ?? "-"} scope=${
      args.phaseScope ? j(args.phaseScope) : "-"
    }`,
  );
  const steps = golden.script.sprints;
  const step = steps[Math.min(golden.sprintCursor, steps.length - 1)] ?? {};
  golden.sprintCursor++;
  for (const c of step.chunks ?? []) yield { type: "content", content: c } as StreamChunk;
  if (step.halt) {
    yield { type: "halt", haltChunk: { reason: step.halt, sprintN: args.sprintN } } as unknown as StreamChunk;
  }
  if (step.throws) throw new Error(step.throws);
  return iterAt(args.sprintN, step.iter);
}

export function fakeSprintRunner(orig: Record<string, unknown>) {
  return { ...orig, runSprint: (a: Parameters<typeof scriptedSprint>[0]) => scriptedSprint(a) };
}

export function fakeSprintTracking(orig: Record<string, unknown>) {
  return {
    ...orig,
    runSprintTracked: (a: Parameters<typeof scriptedSprint>[0]) => {
      rec("tracked");
      return scriptedSprint(a);
    },
  };
}

export function fakeLoopDriver(orig: Record<string, unknown>) {
  return {
    ...orig,
    runLoopDriver: async function* (ctx: Record<string, unknown>) {
      rec(
        `driver idea=${ctx.idea} keys=${Object.keys(ctx)
          .filter((k) => ctx[k] !== undefined)
          .sort()
          .join(",")}`,
      );
      for (const c of golden.script.driver.chunks ?? []) yield { type: "content", content: c } as StreamChunk;
      if (golden.script.driver.roadmapSpec !== undefined) {
        const { updateRunFile } = await import("../../flow/run-manager.js");
        await updateRunFile(String(ctx.flowDir), String(ctx.runId), "roadmap.md", {
          preamble: "",
          sections: new Map([["Product Specification", golden.script.driver.roadmapSpec]]),
        });
      }
      if (golden.script.driver.throws) throw new Error(golden.script.driver.throws);
      return golden.script.driver.result;
    },
  };
}

export function fakePhaseRunner(orig: Record<string, unknown>) {
  return {
    ...orig,
    runPhases: (a: PhaseArgs) => {
      rec(`runPhases idea=${a.idea} leaderModelId=${a.leaderModelId} cwd=${a.projectCwd ? "set" : "-"}`);
      if (golden.script.phases) return golden.script.phases(a);
      // biome-ignore lint/correctness/useYield: a phase run that yields nothing
      return (async function* () {
        return { pass: true };
      })();
    },
  };
}

export function fakeDiscoveryPersistence(orig: Record<string, unknown>) {
  return {
    ...orig,
    readProjectContext: async () => {
      rec("readProjectContext");
      return golden.script.projectContext;
    },
  };
}

export function fakeGather(orig: Record<string, unknown>) {
  return {
    ...orig,
    clarifiedSpecFromContext: () => ({
      problemStatement: "ctx problem",
      constraints: [],
      successCriteria: ["c1"],
      scope: "ctx scope",
      rawQA: [],
      resolved: {},
    }),
  };
}

export function fakeBacklogStore(orig: Record<string, unknown>) {
  return {
    ...orig,
    readBacklog: async () => (golden.script.backlog.existing ? { runId: "r", items: [] } : null),
    writeBacklog: async () => rec("writeBacklog"),
  };
}

function planOf(n: number) {
  return {
    runId: "r",
    sprints: Array.from({ length: n }, (_, i) => ({ id: `sp-${i + 1}`, number: i + 1, goal: "g", itemIds: [] })),
    createdAtUtc: "2026-01-01T00:00:00.000Z",
  };
}

export function fakeSprintStore(orig: Record<string, unknown>) {
  return {
    ...orig,
    readSprintPlan: async () => (golden.script.plan.existing ? planOf(golden.script.plan.sprints ?? 1) : null),
    writeSprintPlan: async () => rec("writeSprintPlan"),
    setActiveSprint: async (_f: string, _r: string, id: string) => {
      rec(`setActiveSprint ${id}`);
      if (golden.script.plan.activeThrows) throw new Error("active write failed");
    },
  };
}

export function fakeBacklogBuilder(orig: Record<string, unknown>) {
  return {
    ...orig,
    buildBacklog: async (a: { productSlug: string; spec: { problemStatement: string }; leaderModelId: string }) => {
      rec(`buildBacklog slug=${a.productSlug} problem=${a.spec.problemStatement} leader=${a.leaderModelId}`);
      if (golden.script.backlog.buildThrows) throw new Error(golden.script.backlog.buildThrows);
      return { runId: "r", items: [] };
    },
  };
}

export function fakeSprintPlanner(orig: Record<string, unknown>) {
  return {
    ...orig,
    planSprints: async (a: { targetEffortPerSprint: number }) => {
      rec(`planSprints effort=${a.targetEffortPerSprint}`);
      if (golden.script.plan.planThrows) throw new Error(golden.script.plan.planThrows);
      return planOf(golden.script.plan.sprints ?? 1);
    },
    applySprintAssignments: async () => rec("applySprintAssignments"),
  };
}

export function fakeCrossRunMemory(orig: Record<string, unknown>) {
  return {
    ...orig,
    extractRunToEE: async (_f: string, _r: string, cwd: string) => {
      rec(`extractRunToEE cwd=${cwd}`);
      return { ok: true, durationMs: 1.4, mistakes: 0, stored: 2 };
    },
    composeRunTranscript: async () => golden.script.transcript,
  };
}

export function fakeShipPolish(orig: Record<string, unknown>) {
  return {
    ...orig,
    polishDelivery: async () => {
      rec("polishDelivery");
      const p = golden.script.polish;
      if ("throws" in p) throw new Error(p.throws);
      return { notes: p.notes };
    },
  };
}

export function fakePhaseOutcome(orig: Record<string, unknown>) {
  return { ...orig, fireAndForgetPhaseOutcome: (a: unknown) => rec(`phaseOutcome ${j(a)}`) };
}

export function fakeMaintain(orig: Record<string, unknown>) {
  return {
    ...orig,
    gatherCodebaseIntel: async (a: { task: { kind: string; title: string; acceptance_criteria: string[] } }) => {
      rec(`gatherIntel kind=${a.task.kind} title=${a.task.title} criteria=${j(a.task.acceptance_criteria)}`);
      return {
        candidateFiles: [{ path: "src/a.ts" }],
        impactRadius: ["src/a.ts", "src/b.ts"],
        regressionTests: ["src/a.test.ts"],
      };
    },
    runMaintenanceTask: async function* (a: {
      task: { candidateFiles: string[]; impactRadius: string[]; regressionTestFiles: string[] };
      ctx: Record<string, unknown>;
      leaderModelId: string;
      costAware: boolean;
    }) {
      rec(
        `maintenanceTask files=${j(a.task.candidateFiles)} radius=${j(a.task.impactRadius)} tests=${j(
          a.task.regressionTestFiles,
        )} leader=${a.leaderModelId} costAware=${a.costAware} ctx=${Object.keys(a.ctx).sort().join(",")}`,
      );
      yield { type: "content", content: "task: editing" } as StreamChunk;
      const m = golden.script.maintain;
      return { status: m.status, failureReason: m.failureReason };
    },
    buildPr: async (a: { costAware: boolean }) => {
      rec(`buildPr costAware=${a.costAware}`);
      if (golden.script.maintain.buildPrThrows) throw new Error(golden.script.maintain.buildPrThrows);
      return {
        title: "Fix the thing",
        branch: "maint/fix-thing",
        body: "PR body",
        diff: "+a\n-b",
        changedFiles: ["src/a.ts", "src/c.ts"],
        filesOutsideRadius: ["src/c.ts"],
      };
    },
    ghCreatePr: async (a: { branch: string }) => {
      rec(`ghCreatePr branch=${a.branch}`);
      return golden.script.maintain.gh ?? { ok: false, reason: "no gh script" };
    },
  };
}

/**
 * Guard only. chatEnvConfig loads the factory with a CJS `require("../chat/factory.js")`,
 * which under vitest neither goes through `vi.mock` nor resolves (`.js` → `.ts` is a
 * Bun/vite mapping, not Node's): it throws "Cannot find module", is logged, and chat is
 * off. The chat fakes below therefore stay unreached; they exist so a future change that
 * makes chat reachable here cannot reach a real provider.
 */
export function fakeChatFactory(orig: Record<string, unknown>) {
  return { ...orig, readChatProvider: () => null };
}

export function fakeChannelManager(orig: Record<string, unknown>) {
  return {
    ...orig,
    ensureChannel: async (a: { guildId: string; slug: string; displayName: string }) => {
      rec(`ensureChannel guild=${a.guildId} slug=${a.slug} name=${a.displayName}`);
      return golden.script.channel ? { channelId: "chan-1" } : null;
    },
  };
}

export function fakeVerdictResolver(orig: Record<string, unknown>) {
  return {
    ...orig,
    discordAwaitVerdict: async (a: Record<string, unknown>) => {
      rec(
        `discordAwaitVerdict phase=${a.phaseId} sprint=${a.sprintN} slug=${a.productSlug} channel=${a.channelId} summary=${a.reviewSummary}`,
      );
      return { verdict: "accept" };
    },
  };
}

export function fakeBroadcastBus(orig: Record<string, unknown>) {
  return {
    ...orig,
    publish: async (a: { channelId: string; type: string; content: string }) =>
      rec(`publish channel=${a.channelId} type=${a.type} content=${a.content}`),
  };
}

export function fakeAutoFire(orig: Record<string, unknown>) {
  return {
    ...orig,
    maybeAutoFire: async (e: Record<string, unknown>, deps: Record<string, unknown>) =>
      rec(`autoFire ${j(e)} chat=${chatName(deps.chat)}`),
  };
}

/** The chat client's identity: the fake factory's `name`, else the real provider's class name. */
function chatName(c: unknown): string {
  const o = c as { name?: string; constructor?: { name?: string } } | null;
  return o?.name ?? o?.constructor?.name ?? String(c);
}

export function fakeActiveRun(orig: Record<string, unknown>) {
  return {
    ...orig,
    setWorkspaceFocus: async (_f: string, a: unknown) => rec(`focus:set ${j(a)}`),
    clearWorkspaceFocus: () => rec("focus:clear"),
  };
}

export function fakeInteractionSink(orig: Record<string, unknown>) {
  return {
    ...orig,
    logRunInteraction: (sid: unknown, kind: string, row: unknown) => rec(`runInteraction ${kind} ${j(sid)} ${j(row)}`),
  };
}

export function fakeStorage(orig: Record<string, unknown>) {
  return { ...orig, logUIInteraction: (sid: unknown, row: unknown) => rec(`ui ${j(sid)} ${j(row)}`) };
}

export function fakeDiscoveryDetection(orig: Record<string, unknown>) {
  return {
    ...orig,
    detectExistingProject: async () => {
      rec("detectExistingProject");
      if (golden.script.existingProject === "throw") throw new Error("probe failed");
      return { classification: golden.script.existingProject };
    },
  };
}

export function fakeFlags(orig: Record<string, unknown>) {
  return { ...orig, isFlowNativeEnabled: () => golden.script.flowNative };
}

export function fakeProductWorkspace(orig: Record<string, unknown>) {
  return {
    ...orig,
    ensureProductPlanningWorkspace: (_cwd: string, a: unknown) => {
      rec(`ensureProductPlanningWorkspace ${j(a)}`);
      return "";
    },
  };
}

export function fakeCostPreview(orig: Record<string, unknown>) {
  return {
    ...orig,
    previewRunCost: (a: unknown) => ({ args: a }),
    formatCostPreview: (p: { args: unknown }) => `COST-PREVIEW ${j(p.args)}`,
  };
}

export function fakeDebateCheckpoint(orig: Record<string, unknown>) {
  return { ...orig, readDebateCheckpoint: async () => golden.script.checkpoint };
}

export function fakeUndebatedGate(orig: Record<string, unknown>) {
  return {
    ...orig,
    enforceUndebatedCriteriaGate: async function* (a: { audit: (d: Record<string, unknown>) => void }) {
      rec("undebatedGate");
      a.audit({ decision: golden.script.undebatedProceed ? "proceed" : "halt" });
      yield { type: "content", content: "gate: checked" } as StreamChunk;
      return golden.script.undebatedProceed
        ? { proceed: true, undebated: [] }
        : { proceed: false, undebated: [{ id: "AC-9", text: "nobody debated this" }] };
    },
    undebatedHaltDetail: (u: Array<{ id: string }>) => `undebated: ${u.map((x) => x.id).join(",")}`,
  };
}

export function fakePhaseBudget(orig: Record<string, unknown>) {
  return { ...orig, renderPhaseSpendSummary: async () => "  PHASE-SPEND" };
}

export function fakeLeader(orig: Record<string, unknown>) {
  return { ...orig, resolveLeaderModel: (s: string) => `leader-of-${s}` };
}

// ── Seeding + driving ────────────────────────────────────────────────────────

export interface SeedRun {
  idea?: string;
  /** Leave the manifest without an idea (createRun's skeleton). */
  noIdea?: boolean;
  aborted?: boolean;
  done?: boolean;
  createdAt?: string;
  iterations?: Array<Partial<IterationState> & { sprintN: number }>;
  digest?: { stage: string; nextAction: string; sprintN?: number; score?: number; verify?: string };
  outcomes?: Array<{
    sprintN: number;
    pass: boolean;
    score: number;
    verify: string;
    failedCondition?: string;
    reason?: string;
  }>;
}

export async function seedRun(flowDir: string, s: SeedRun): Promise<string> {
  const { createRun, updateRunFile, loadRun } = await import("../../flow/run-manager.js");
  const { writeManifest, appendIteration } = await import("../artifact-io.js");
  const { renderResumeDigest, writeSprintOutcome } = await import("../../flow/run-artifacts.js");
  const run = await createRun(flowDir);
  if (!s.noIdea) {
    await writeManifest(flowDir, run.id, {
      idea: s.idea ?? "seeded idea",
      doneThreshold: 0.9,
      createdAt: new Date(s.createdAt ?? "2026-01-01T00:00:00.000Z"),
      ...(s.aborted ? { aborted: true } : {}),
      ...(s.done ? { doneAt: new Date("2026-01-02T00:00:00.000Z") } : {}),
    });
  }
  for (const it of s.iterations ?? []) await appendIteration(flowDir, run.id, iterAt(it.sprintN, it));
  if (s.digest) {
    const loaded = await loadRun(flowDir, run.id);
    const state = loaded!.state;
    state.sections.set("Resume Digest", renderResumeDigest(s.digest));
    await updateRunFile(flowDir, run.id, "state.md", state);
  }
  for (const o of s.outcomes ?? []) await writeSprintOutcome(flowDir, run.id, o as never);
  return run.id;
}

export interface GoldenRecord {
  chunks: string[];
  result: unknown;
  manifests: Record<string, unknown>;
  events: unknown[];
  calls: string[];
}

export function newDirs(): { flowDir: string; cwd: string } {
  const flowDir = realpathSync(mkdtempSync(join(tmpdir(), "pl-golden-flow-")));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pl-golden-cwd-")));
  return { flowDir, cwd };
}

function firstLine(args: unknown[]): string {
  return args
    .map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ")
    .split("\n")[0]!;
}

function chunkLine(c: StreamChunk): string {
  const o = c as unknown as Record<string, unknown>;
  if (o.type === "halt") return `[halt] ${j(o.haltChunk)}`;
  if (o.type === "error") return `[error] ${String(o.content)}`;
  if (o.type === "push_notification") return `[push] ${String(o.content)}`;
  return `[${String(o.type)}] ${String(o.content ?? "")}`;
}

export interface RunOpts {
  [k: string]: unknown;
}

/**
 * Run `runProductLoop` with `script` and return the scrubbed record. `opts`
 * overrides the default ProductLoopOptions; `dirs` lets a test seed runs first.
 * `env` is applied for the duration of the run only.
 */
export async function runGolden(
  script: PlScript,
  opts: RunOpts = {},
  dirs: { flowDir: string; cwd: string } = newDirs(),
  env: Record<string, string | undefined> = {},
): Promise<GoldenRecord> {
  golden.script = script;
  golden.calls = [];
  golden.sprintCursor = 0;
  const events: unknown[] = [];
  const g = globalThis as Record<string, unknown>;
  g.__muonroiAgentRuntime = {
    emitEvent: (e: Record<string, unknown>) => {
      const { ts: _ts, ...rest } = e;
      events.push(rest);
    },
  };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { runProductLoop } = await import("../index.js");
  // Error/warn logs are part of the record (No Silent Catch): first line only, so a
  // `require` stack naming the calling module's file cannot leak a module path in.
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...a: unknown[]) => rec(`stderr ${firstLine(a)}`);
  console.warn = (...a: unknown[]) => rec(`warn ${firstLine(a)}`);
  const chunks: string[] = [];
  let result: unknown;
  try {
    const gen = runProductLoop({
      flowDir: dirs.flowDir,
      cwd: dirs.cwd,
      idea: "build a widget",
      subcommand: "start",
      sessionModelId: "golden-session-model",
      sessionId: "golden-session",
      llm: {
        generate: async (model: string, _s: string, prompt: string) => {
          rec(`llm.generate model=${model} prompt=${prompt}`);
          return "leader text";
        },
        research: async () => "",
      },
      flags: { doneThreshold: 0.9 },
      respondToQuestion: async (id: string) => {
        rec(`question ${id}`);
        return golden.script.answers[id] ?? null;
      },
      respondToPreflight: async (id: string) => {
        rec(`preflight ${id}`);
        return golden.script.preflight;
      },
      processMessageFn: async function* () {
        yield { type: "content", content: "pm" } as StreamChunk;
      },
      detectVerifyRecipe: async () => null,
      roleAssignments: new Map(),
      mode: "new",
      complexity: "high",
      ...opts,
    } as never);
    while (true) {
      const step = await gen.next();
      if (step.done) {
        result = step.value;
        break;
      }
      chunks.push(chunkLine(step.value as StreamChunk));
    }
  } catch (err) {
    result = { threw: (err as Error).message };
  } finally {
    console.error = origError;
    console.warn = origWarn;
    delete g.__muonroiAgentRuntime;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const manifests: Record<string, unknown> = {};
  const { readManifest } = await import("../artifact-io.js");
  let ids: string[] = [];
  try {
    ids = (await fs.readdir(join(dirs.flowDir, "runs"), { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR") {
      throw err;
    }
  }
  for (const id of ids) {
    const m = await readManifest(dirs.flowDir, id);
    let prMd: string | null = null;
    try {
      prMd = await fs.readFile(join(dirs.flowDir, "runs", id, "pr.md"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    manifests[id] = m
      ? {
          idea: m.idea,
          maxSprints: m.maxSprints ?? null,
          aborted: m.aborted ?? false,
          doneAt: !!m.doneAt,
          verdict: m.verdict ?? null,
          ...(prMd !== null ? { prMd } : {}),
        }
      : null;
  }

  const raw: GoldenRecord = { chunks, result, manifests, events, calls: golden.calls.slice() };
  return scrub(raw, ids, dirs);
}

function scrub(r: GoldenRecord, ids: string[], dirs: { flowDir: string; cwd: string }): GoldenRecord {
  let text = JSON.stringify(r);
  // Run ids by order of first appearance in the record.
  const order = ids
    .map((id) => ({ id, at: text.indexOf(id) }))
    .sort((a, b) => (a.at === -1 ? 1e12 : a.at) - (b.at === -1 ? 1e12 : b.at));
  order.forEach(({ id }, i) => {
    text = text.split(id).join(`RUN${i + 1}`);
  });
  for (const [dir, tag] of [
    [dirs.flowDir, "<FLOW>"],
    [dirs.cwd, "<CWD>"],
    [process.cwd(), "<PROCESS_CWD>"],
  ] as const) {
    const variants = [dir, dir.replace(/\\/g, "/"), dir.replace(/\\/g, "\\\\")];
    for (const v of variants) text = text.split(JSON.stringify(v).slice(1, -1)).join(tag);
  }
  text = text.replace(/\\\\/g, "/");
  text = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ISO>");
  return JSON.parse(text) as GoldenRecord;
}
