/**
 * Golden-record helper for `StreamRunner.setup` (stream-runner.ts).
 *
 * Drives ONE real `setup()` (real createBuiltinTools, BashTool, wrappers, gates, runtime
 * resolution) in a temp workspace and reduces what it did to a stable, comparable record:
 *   - `outcome`: prepared / short-circuit (with its result) / `throw:<message>`;
 *   - `prepared`: sorted tool names, scrubbed childSystem (length, sha, grant tail),
 *     childMessages, maxSteps, initialDetail/lastActivity, providerOptions and the flags;
 *   - `trace`: every call setup makes to its collaborators, in order (pass-through spies);
 *   - `activity`, `statusBar`, `logs`: onActivity details, statusBarStore.setState calls,
 *     `level:namespace:message` logger keys;
 *   - `saves`: saveDelegationToolResult calls in order (durable tool evidence);
 *   - `probe`: what the scenario's tool executions returned after setup.
 *
 * The setup split moves setup's code between modules; these records must stay
 * byte-identical across every move commit. The worker base prompt is replaced by a
 * marker of its arguments and the [ENV] shell line by a constant: both are
 * platform-dependent, and building them is not setup's job.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import * as mcpPool from "../../mcp/client-pool.js";
import * as playbook from "../../pil/cheap-model-playbook.js";
import * as capabilities from "../../providers/capabilities.js";
import * as zodPatch from "../../providers/patch-zod-schema.js";
import * as runtime from "../../providers/runtime.js";
import { statusBarStore } from "../../state/status-bar-store.js";
import type { BashTool } from "../../tools/bash.js";
import * as registry from "../../tools/registry.js";
import * as runGate from "../../tools/run-gate.js";
import * as writeScope from "../../tools/worker-write-scope.js";
import type { TaskRequest } from "../../types/index.js";
import * as idealScope from "../../utils/ideal-run-scope.js";
import * as loggerModule from "../../utils/logger.js";
import { logger } from "../../utils/logger.js";
import * as settings from "../../utils/settings.js";
import * as verifyEntry from "../../verify/entrypoint.js";
import * as mutationGate from "../../workflow/mutation-gate.js";
import * as dedup from "../cross-turn-dedup.js";
import * as mailbox from "../delegation-mailbox.js";
import type { StoredDelegation } from "../delegations.js";
import * as delegations from "../delegations.js";
import * as policy from "../orchestration-policy.js";
import * as prompts from "../prompts.js";
import * as readBudget from "../read-path-budget.js";
import * as repeat from "../repeat-failure-refusal.js";
import { type PreparedSubAgentCall, StreamRunner, type StreamRunnerDeps } from "../stream-runner.js";
import * as cap from "../sub-agent-cap.js";
import * as approvals from "../worker-approval.js";
import * as dispatchGuard from "../worker-dispatch-guard.js";
import { WorkerEvidence } from "../worker-grounding.js";

export interface SetupContext {
  home: string;
  cwd: string;
  jobPath: string;
  fast: string;
  balanced: string;
}

export interface SetupScenario {
  /** cwd defaults to the temp project; `artifactJobPath: true` → the temp job file. */
  request: Omit<Partial<TaskRequest>, "artifactJobPath"> & { agent: string; artifactJobPath?: boolean };
  /** Write a delegation record at jobPath (merged over a running general job). */
  job?: Partial<StoredDelegation>;
  permissionMode?: "yolo" | "auto-edit" | "safe";
  /** deps.getModelId (the top model); default = the child's fast model (no routed status). */
  topModel?: "fast" | "balanced";
  sessionId?: string;
  promptCacheSessionId?: string;
  files?: Record<string, string>;
  /**
   * Replace a traced collaborator by its export name (the call is still traced).
   * Also: `loadMcpServers`, `acquireMcpTools` (default: no servers, an empty bundle)
   * and `saveDelegationToolResult` (default: the real save).
   */
  overrides?: (ctx: SetupContext) => Record<string, SetupOverride>;
  /** Tool executions after a prepared setup; the return value is recorded (scrubbed). */
  probe?: (prepared: PreparedSubAgentCall, ctx: SetupContext) => Promise<unknown>;
}

export interface SetupGolden {
  outcome: unknown;
  prepared?: Record<string, unknown>;
  trace: string[];
  activity: string[];
  statusBar: string[];
  logs: string[];
  saves: string[];
  probe?: unknown;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SHA = /\b[0-9a-f]{64}\b/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

function pathForms(p: string): string[] {
  const forms = new Set<string>();
  for (const base of [p, safeRealpath(p)]) {
    forms.add(JSON.stringify(base).slice(1, -1));
    forms.add(base);
    forms.add(base.replaceAll("\\", "/"));
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    // The temp home may already be gone in a late scrub; the raw path still scrubs.
    console.debug(`[worker-setup-golden] realpath skipped: ${(err as Error).message}`);
    return p;
  }
}

function makeScrub(home: string): (s: string) => string {
  const forms = pathForms(home);
  return (s: string) =>
    forms
      .reduce((out, form) => out.split(form).join("<HOME>"), s)
      .replace(/workspace-[0-9a-f]{10}/g, "workspace-<hash>")
      // Path separators (raw or JSON-escaped) read the same on every platform.
      .replace(/([\w>.-])\\+(?=[\w.<-])/g, "$1/")
      .replace(UUID, "<uuid>")
      .replace(SHA, "<sha256>")
      .replace(ISO, "<time>");
}

/** Recursively scrub strings inside a JSON-able value. */
function scrubValue(value: unknown, scrub: (s: string) => string): unknown {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, scrub));
  if (value && typeof value === "object") {
    if (value instanceof Error) return `Error:${scrub(value.message)}`;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(v, scrub)]));
  }
  return value;
}

const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > 2 * n ? `${flat.slice(0, n)}…${flat.slice(-n)}(${flat.length})` : flat;
};

function describeArg(arg: unknown): string {
  if (arg === undefined) return "undefined";
  if (arg === null) return "null";
  if (typeof arg === "function") return "fn";
  if (typeof arg === "string") return JSON.stringify(arg);
  if (typeof arg !== "object") return String(arg);
  if (Array.isArray(arg)) return `[${arg.map(describeArg).join(",")}]`;
  const tools = Object.entries(arg as Record<string, unknown>);
  // A ToolSet: name its tools (their order is the wrapper layering's input).
  if (tools.length > 0 && tools.every(([, t]) => t && typeof t === "object" && "inputSchema" in (t as object)))
    return `tools(${tools.map(([n]) => n).join(",")})`;
  return `{${Object.keys(arg as object).join(",")}}`;
}

type AnyFn = (...args: unknown[]) => unknown;
/** Replaces a traced collaborator: receives its arguments and the real function. */
export type SetupOverride = (args: unknown[], original: AnyFn) => unknown;

/** Spy that records `label(args)`, then runs the scenario override or the original. */
function trace<T extends object>(
  ns: T,
  name: keyof T & string,
  out: string[],
  scrub: (s: string) => string,
  overrides: Record<string, SetupOverride> | undefined,
  label: (args: unknown[]) => string = (args) => args.map(describeArg).join(", "),
) {
  const original = ns[name] as unknown as AnyFn;
  const override = overrides?.[name];
  return vi.spyOn(ns, name as never).mockImplementation(((...args: unknown[]) => {
    out.push(scrub(`${name}(${label(args)})`));
    return override ? override(args, original) : original(...args);
  }) as never);
}

export async function runSetupGolden(s: SetupScenario): Promise<SetupGolden> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "worker-setup-golden-"));
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  for (const [file, content] of Object.entries(s.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  }
  const prevHome = process.env.MUONROI_CLI_HOME;
  process.env.MUONROI_CLI_HOME = home;
  const scrub = makeScrub(home);
  const { getTestModels } = await import("../../__test-helpers__/catalog-fixtures.js");
  const models = getTestModels();
  const dir = path.join(home, "delegations", `workspace-${createHash("sha1").update(cwd).digest("hex").slice(0, 10)}`);
  fs.mkdirSync(dir, { recursive: true });
  const jobPath = path.join(dir, "golden-worker.json");
  if (s.job) {
    const record: StoredDelegation = {
      id: "golden-worker",
      messagingProtocol: 1,
      agent: "general",
      kind: "task",
      description: "Setup golden",
      prompt: "Golden scope",
      cwd,
      model: models.fast,
      modelId: models.fast,
      sandboxMode: "off",
      maxToolRounds: 4,
      maxTokens: 1000,
      status: "running",
      pid: process.pid,
      startedAt: "2026-12-20T00:00:00.000Z",
      outputPath: path.join(dir, "golden-worker.md"),
      parentSessionId: "owner",
      ...s.job,
    };
    fs.writeFileSync(jobPath, JSON.stringify(record));
  }
  const ctx: SetupContext = { home, cwd, jobPath, fast: models.fast, balanced: models.balanced };
  const traceOut: string[] = [];
  const activity: string[] = [];
  const statusBar: string[] = [];
  const logs: string[] = [];
  const saves: string[] = [];
  const overrides = s.overrides?.(ctx);
  const t = <T extends object>(ns: T, name: keyof T & string, label?: (args: unknown[]) => string) =>
    trace(ns, name, traceOut, scrub, overrides, label);
  const spies: Array<{ mockRestore(): void }> = [
    vi.spyOn(logger, "file").mockImplementation((level, ns, msg) => {
      logs.push(`${level}:${ns}:${scrub(msg)}`);
    }),
    ...(["debug", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(logger, level).mockImplementation(((ns: string, msg: string) => {
        logs.push(`${level}:${ns}:${scrub(msg)}`);
      }) as never),
    ),
    vi.spyOn(loggerModule, "appendDiagnostic").mockImplementation((level, ns, msg) => {
      logs.push(`diag:${level}:${ns}:${scrub(msg)}`);
      return true;
    }),
    vi.spyOn(statusBarStore, "setState").mockImplementation(((patch: unknown) => {
      statusBar.push(scrub(JSON.stringify(patch)));
    }) as never),
    // Platform-dependent prompt text: replaced by markers (see the header).
    vi
      .spyOn(prompts, "buildSubagentPrompt")
      .mockImplementation((request, cwdArg, custom, mode, subagents, sandbox, provider, granted) => {
        traceOut.push(`buildSubagentPrompt(granted=${(granted ?? []).length})`);
        return scrub(
          `[BASE agent=${request.agent} cwd=${cwdArg} custom=${custom?.name ?? "-"} sandbox=${mode} subagents=${subagents?.length ?? 0} settings=${JSON.stringify(sandbox ?? null)} provider=${provider} granted=${(granted ?? []).join(",")}]`,
        );
      }),
    vi.spyOn(playbook, "cheapModelShellLine").mockReturnValue("<shell-line>"),
  ];
  const fixed = (name: string, fallback: AnyFn): SetupOverride => overrides?.[name] ?? ((args) => fallback(...args));
  const mcpServers = fixed("loadMcpServers", () => []);
  const mcpBundle = fixed("acquireMcpTools", async () => ({
    tools: {},
    errors: [],
    needsKey: [],
    close: async () => {},
  }));
  const save = fixed("saveDelegationToolResult", delegations.saveDelegationToolResult as unknown as AnyFn);
  const originalSave = delegations.saveDelegationToolResult as unknown as AnyFn;
  const originalAcquire = mcpPool.acquireMcpTools as unknown as AnyFn;
  spies.push(
    vi.spyOn(settings, "loadMcpServers").mockImplementation(((...args: unknown[]) => {
      traceOut.push("loadMcpServers()");
      return mcpServers(args, () => []);
    }) as never),
    vi.spyOn(mcpPool, "acquireMcpTools").mockImplementation(((...args: unknown[]) => {
      const opts = args[1] as { criticalServerIds?: unknown; onOAuthRequired?: unknown };
      traceOut.push(
        `acquireMcpTools(servers=${(args[0] as unknown[]).length}, critical=${JSON.stringify(opts?.criticalServerIds)}, oauth=${typeof opts?.onOAuthRequired})`,
      );
      return mcpBundle(args, originalAcquire);
    }) as never),
    vi.spyOn(delegations, "saveDelegationToolResult").mockImplementation(((...args: unknown[]) => {
      const result = args[4];
      const failed = !!result && typeof result === "object" && (result as { success?: unknown }).success === false;
      saves.push(scrub(`${String(args[2])}#${String(args[1])}${failed ? ":error" : ""}`));
      return save(args, originalSave);
    }) as never),
  );
  // Collaborator call order. Labels name ToolSets by their tool names.
  const traced = [
    t(policy, "workerMcpGrantError", () => ""),
    t(dispatchGuard, "workerCommandCapabilityError", () => ""),
    t(runGate, "resolveGateCatalog"),
    t(settings, "loadValidSubAgents", () => ""),
    t(prompts, "findCustomSubagent", (a) => describeArg(a[0])),
    t(verifyEntry, "prepareVerifySandbox", (a) =>
      [a[0], a[1], a[2], a[3], a[4], a[5]].map((v, i) => (i === 1 ? JSON.stringify(v) : describeArg(v))).join(", "),
    ),
    t(settings, "getCurrentShellSettings", () => ""),
    t(registry, "createBuiltinTools", (a) => {
      const opts = a[2] as Record<string, unknown>;
      return `${String(a[1])}, {${Object.entries(opts)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k)
        .join(",")}}`;
    }),
    t(delegations, "readReviewArtifact"),
    t(mutationGate, "evaluateMutationGate"),
    t(settings, "getSubAgentBudgetChars", () => ""),
    t(cap, "wrapToolSetWithCap", (a) => `${describeArg(a[0])}, ${JSON.stringify(a[1])}`),
    t(dedup, "wrapToolSetWithDedup"),
    t(readBudget, "wrapToolSetWithReadBudget"),
    t(repeat, "wrapToolSetWithRepeatRefusal"),
    t(policy, "filterExecutionTools", (a) => `${describeArg(a[0])}, ${String(a[2])}, ${describeArg(a[3])}`),
    t(runtime, "resolveModelRuntime", (a) => `${describeArg(a[0])}, ${JSON.stringify(a[1])}`),
    t(capabilities, "getProviderCapabilities"),
    t(zodPatch, "captureToolSchemas"),
    t(writeScope, "filterScopedWorkerTools"),
    t(policy, "filterReviewTools", (a) => describeArg(a[0])),
    t(delegations, "loadDelegation"),
    t(approvals, "gateWorkerTools", (a) => `${describeArg(a[0])}, ${describeArg(a[1])}, ${describeArg(a[2])}`),
    t(cap, "wrapWorkerToolBudget", (a) => describeArg(a[0])),
    t(idealScope, "isIdealRunUnlimited", () => ""),
    t(runtime, "buildTurnProviderOptions", (a) => JSON.stringify(a[1])),
    t(prompts, "applyModelConstraints", (a) => describeArg(a[1])),
    t(approvals, "requestWorkerApproval", (a) => [a[1], a[2], a[3]].map(describeArg).join(", ")),
    t(mailbox, "appendWorkerMessage", (a) => [a[1], a[2], a[3]].map(describeArg).join(", ")),
  ];
  const originalWrap = WorkerEvidence.prototype.wrap;
  const wrapSpy = vi.spyOn(WorkerEvidence.prototype, "wrap").mockImplementation(function (this: WorkerEvidence, tools) {
    traceOut.push(`WorkerEvidence.wrap(${describeArg(tools)})`);
    return originalWrap.call(this, tools);
  });
  const deps: StreamRunnerDeps = {
    getPermissionMode: () => s.permissionMode ?? "yolo",
    resolveModelForTask: (kind) => {
      traceOut.push(`deps.resolveModelForTask(${kind})`);
      return models.fast;
    },
    getModelId: () => (s.topModel === "balanced" ? models.balanced : models.fast),
    getProviderId: () => "golden-provider" as never,
    getBash: () =>
      ({ getCwd: () => cwd, getSandboxMode: () => "off", getSandboxSettings: () => ({}) }) as unknown as BashTool,
    getMaxToolRounds: () => 7,
    getMaxTokens: () => 1000,
    isBatchApiEnabled: () => false,
    getCrossTurnDedup: () => null,
    getReadBudget: () => null,
    recordUsage: () => {},
    setCurrentCallId: () => {},
    setLastProviderOptionsShape: () => {},
    getSessionId: () => s.sessionId,
    ...(s.promptCacheSessionId ? { getPromptCacheSessionId: () => s.promptCacheSessionId } : {}),
    runTaskRequestBatch: async () => ({ success: false, output: "unused" }),
  };
  const { artifactJobPath, ...rest } = s.request;
  const request = { cwd, description: "Setup golden", prompt: "Golden scope", ...rest } as TaskRequest;
  if (artifactJobPath) request.artifactJobPath = jobPath;
  let prepared: PreparedSubAgentCall | undefined;
  const record: SetupGolden = { outcome: undefined, trace: traceOut, activity, statusBar, logs, saves };
  try {
    let outcome: Awaited<ReturnType<StreamRunner["setup"]>> | undefined;
    try {
      outcome = await new StreamRunner(deps).setup(request, (d) => activity.push(scrub(d)));
    } catch (err) {
      record.outcome = `throw:${scrub(String((err as Error)?.message ?? err))}`;
    }
    if (outcome?.kind === "short-circuit") {
      record.outcome = {
        kind: "short-circuit",
        result: scrubValue(outcome.result, scrub),
        closeMcp: !!outcome.closeMcp,
      };
    } else if (outcome?.kind === "prepared") {
      prepared = outcome.prepared;
      record.outcome = "prepared";
      record.prepared = describePrepared(prepared, scrub);
      traceOut.push("--- setup returned ---");
      if (s.probe) record.probe = scrubValue(await s.probe(prepared, ctx), scrub);
      if (s.probe) {
        record.prepared.afterProbe = scrubValue(
          {
            artifactFailure: prepared.artifactFailure,
            gateObservations: prepared.gateObservations,
            reviewEvidence: prepared.reviewEvidence,
            workerEvidence: prepared.workerEvidence?.verifications().length,
          },
          scrub,
        );
      }
    }
  } finally {
    await prepared?.childBash.cleanup?.();
    for (const spy of [...spies, ...traced, wrapSpy]) spy.mockRestore();
    if (prevHome === undefined) delete process.env.MUONROI_CLI_HOME;
    else process.env.MUONROI_CLI_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  return JSON.parse(JSON.stringify(record, (_k, v) => (v === Number.POSITIVE_INFINITY ? "Infinity" : v)));
}

function describePrepared(p: PreparedSubAgentCall, scrub: (s: string) => string): Record<string, unknown> {
  const system = scrub(p.childSystem);
  const grant = system.indexOf("Actual tools granted to this child:");
  return {
    agentKey: p.agentKey,
    childMode: p.childMode,
    model: p.childRuntime.modelId,
    childCwd: scrub(p.childBash.getCwd()),
    tools: Object.keys(p.childTools).sort(),
    toolOrder: Object.keys(p.childTools),
    system: {
      length: system.length,
      sha: createHash("sha256").update(system).digest("hex").slice(0, 16),
      head: clip(system.slice(0, grant < 0 ? system.length : grant), 240),
      grant: grant < 0 ? null : system.slice(grant),
    },
    messages: p.childMessages.map((m) => `${m.role}:${clip(scrub(String(m.content)), 400)}`),
    maxSteps: p.maxSteps,
    initialDetail: p.initialDetail,
    lastActivity: p.lastActivity,
    providerOptions: p.childProviderOptions === undefined ? "undefined" : scrub(JSON.stringify(p.childProviderOptions)),
    useBatchApi: p.useBatchApi,
    closeMcp: !!p.closeMcp,
    taskContext: !!p.taskContext,
    subAgentCapState: !!p.subAgentCapState,
    reviewEvidence: p.reviewEvidence === undefined ? "undefined" : p.reviewEvidence.length,
    artifactFailure: p.artifactFailure,
    gateObservations: p.gateObservations,
    workerEvidence: !!p.workerEvidence,
  };
}

/** Execute a child tool the way the SDK does; returns its result or `throw:<message>`. */
export async function callTool(
  prepared: PreparedSubAgentCall,
  name: string,
  input: Record<string, unknown>,
  toolCallId: string,
): Promise<unknown> {
  const tool = prepared.childTools[name];
  if (!tool?.execute) return `missing:${name}`;
  try {
    const out = await tool.execute(input, { toolCallId, messages: [] });
    return typeof out === "string" ? clip(out, 300) : out;
  } catch (err) {
    return `throw:${(err as Error)?.message ?? String(err)}`;
  }
}
