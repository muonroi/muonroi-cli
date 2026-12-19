/**
 * Characterization of `MessageProcessor.run` (message-processor.ts) BEFORE its
 * split by responsibility (docs/superpowers/plans/2026-12-20-message-processor-split.md).
 *
 * Every collaborator the pre-stream path reaches is replaced by a recorder, and
 * `executeToolEngine` is mocked to capture the argument bag it receives. Each
 * scenario snapshots three records that the move commits must keep identical:
 *   - `chunks`: what the turn yielded (the mocked engine yields one marker);
 *   - `bag`: the engine argument bag, functions masked, timings masked;
 *   - `log`: the ordered side effects — deps calls, breadcrumbs, status-bar
 *     writes, interaction-log rows, EE/telemetry calls, prompt builds.
 */
import { getEventListeners } from "node:events";
import type { ModelMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BashTool } from "../../tools/bash";
import type { CompactionSettings } from "../compaction";
import { ConversationState } from "../conversation-state.js";
import type { CouncilManager } from "../council-manager.js";

const S = vi.hoisted(() => {
  const state = {
    log: [] as string[],
    bags: [] as Array<Record<string, unknown>>,
    engine: "yield" as "yield" | "throw" | "hold",
    engineRelease: null as null | (() => void),
    pilCtx: {} as Record<string, unknown>,
    decision: null as null | Record<string, unknown> | Error,
    policy: { mode: "auto", source: "default" } as { mode: string; source: string },
    providerOf: {} as Record<string, string>,
    disabled: new Set<string>(),
    textOnly: new Set<string>(),
    canHandleImages: true,
    visionPlan: null as null | Record<string, unknown>,
    proxy: "none" as "none" | "ok" | "throw",
    apiKey: null as string | null,
    oauthToken: null as string | null,
    stepDecision: null as null | Record<string, unknown>,
    writeAheadOk: true,
    seqThrows: false,
    approvedPlan: null as string | null,
    debug: false,
    flowNative: false,
    gate: false,
    drainedPhase: null as null | Record<string, unknown>,
    recallPending: [] as Array<{ id: string; collection?: string }>,
    statusState: { routed_from: null as string | null, model: "model-a" },
    abortEvents: [] as Array<Record<string, unknown>>,
    controllers: [] as AbortController[],
  };
  const short = (v: unknown): string => {
    if (typeof v === "function") return "[fn]";
    if (v instanceof AbortController) return "<ctrl>";
    if (typeof AbortSignal !== "undefined" && v instanceof AbortSignal) return "<signal>";
    if (Array.isArray(v) && v.length > 0 && typeof v[0] === "object" && v[0] && "role" in v[0]) {
      return `[${v.length} msgs: ${v.map((m: { role: string }) => m.role).join(",")}]`;
    }
    let s: string;
    try {
      s = JSON.stringify(v) ?? String(v);
    } catch (err) {
      s = `<unserializable ${(err as Error).message}>`;
    }
    return s.length > 400 ? `${s.slice(0, 400)}…` : s;
  };
  const rec = (name: string, ...args: unknown[]) => {
    state.log.push(`${name}(${args.map(short).join(", ")})`);
  };
  return { state, rec, short };
});

vi.mock("../tool-engine.js", () => ({
  executeToolEngine: async function* (bag: Record<string, unknown>) {
    S.state.bags.push(bag);
    S.rec("executeToolEngine");
    if (S.state.engine === "throw") throw new Error("ENGINE_FIXTURE_FAILURE");
    if (S.state.engine === "hold") {
      await new Promise<void>((resolve) => {
        S.state.engineRelease = resolve;
      });
    }
    yield { type: "content", content: "ENGINE" };
  },
}));
vi.mock("../preprocessor.js", () => ({
  prepareTurnContext: (_deps: unknown, userMessage: string, budget: { override?: number }) => {
    S.rec("prepareTurnContext", userMessage, budget.override ?? null);
    return {
      pilCtx: { raw: userMessage, enriched: userMessage, taskType: null, ...S.state.pilCtx },
      pilSupplement: { cancel: () => S.rec("pilSupplement.cancel"), tag: "pilSupplement" },
      _pilStart: 0,
      _naturalCeiling: 40,
      _ceilingTaskType: "general",
      _ceilingSize: "medium",
      _stepCeiling: budget.override ?? 40,
    };
  },
}));
vi.mock("../../council/crash-breadcrumb.js", async (original) => ({
  ...(await original<typeof import("../../council/crash-breadcrumb.js")>()),
  breadcrumb: (name: string, data?: { error?: string }) => S.rec(`bc:${name}`, ...(data?.error ? [data.error] : [])),
}));
vi.mock("../turn-progress.js", async (original) => ({
  ...(await original<typeof import("../turn-progress.js")>()),
  startPeriodicTurnProgressPing: () => () => {},
}));
vi.mock("../../router/decide.js", async (original) => ({
  ...(await original<typeof import("../../router/decide.js")>()),
  decide: async (message: string, opts: Record<string, unknown>) => {
    S.rec("decide", message, { ...opts, pil: "<pil>" });
    if (S.state.decision instanceof Error) throw S.state.decision;
    return S.state.decision ?? { model: null, reason: "fixture-default", taskHash: "hash-1" };
  },
}));
vi.mock("../../router/policy.js", async (original) => ({
  ...(await original<typeof import("../../router/policy.js")>()),
  getRoutingPolicy: () => S.state.policy,
}));
vi.mock("../../router/step-router.js", async (original) => ({
  ...(await original<typeof import("../../router/step-router.js")>()),
  getStepRouterConfig: () => ({ fixture: true }),
  decideStepRouting: (model: string, provider: string, _cfg: unknown, opts: unknown) => {
    S.rec("decideStepRouting", model, provider, opts);
    return S.state.stepDecision ?? { phase1ModelId: model, phase2ModelId: null, reason: "fixture-single-phase" };
  },
}));
vi.mock("../../providers/runtime.js", async (original) => ({
  ...(await original<typeof import("../../providers/runtime.js")>()),
  detectProviderForModel: (model: string) => S.state.providerOf[model] ?? "prov-a",
  resolveModelRuntime: (model: string, opts: Record<string, unknown>) => {
    S.rec("resolveModelRuntime", model, opts);
    return { modelId: model, modelInfo: { id: model }, stage: opts.stage };
  },
  createProviderFactoryAsync: async (providerId: string, opts: unknown) => {
    S.rec("createProviderFactoryAsync", providerId, opts);
    return { factory: Object.assign(() => null, { tag: `factory:${providerId}` }) };
  },
}));
vi.mock("../../providers/vision-proxy.js", async (original) => ({
  ...(await original<typeof import("../../providers/vision-proxy.js")>()),
  needsVisionProxy: (model: string) => S.state.textOnly.has(model),
  canHandleImagesForTextOnlyModel: async () => S.state.canHandleImages,
  planImageHandlingForTextOnlyModel: async (opts: unknown) => {
    S.rec("planImageHandling", opts);
    return S.state.visionPlan ?? { strategy: "proxy" };
  },
  proxyVision: async (messages: ModelMessage[], model: string) => {
    S.rec("proxyVision", messages, model);
    if (S.state.proxy === "throw") throw new Error("PROXY_FIXTURE_FAILURE");
    if (S.state.proxy === "none") return { proxied: false, messages, imageCount: 0 };
    return {
      proxied: true,
      imageCount: messages.length,
      messages: messages.map((m) => ({ ...m, content: `[proxied ${m.role}]` })),
    };
  },
}));
vi.mock("../../providers/keychain.js", async (original) => ({
  ...(await original<typeof import("../../providers/keychain.js")>()),
  loadKeyForProvider: async (providerId: string) => {
    S.rec("loadKeyForProvider", providerId);
    if (S.state.apiKey === null) throw new Error("no key fixture");
    return S.state.apiKey;
  },
}));
vi.mock("../../providers/auth/registry.js", async (original) => ({
  ...(await original<typeof import("../../providers/auth/registry.js")>()),
  getOAuthProviderConfig: async (providerId: string) => {
    S.rec("getOAuthProviderConfig", providerId);
    return S.state.oauthToken === null
      ? null
      : { loadTokensWithRefresh: async () => ({ accessToken: S.state.oauthToken }) };
  },
}));
vi.mock("../../utils/settings.js", async (original) => ({
  ...(await original<typeof import("../../utils/settings.js")>()),
  isProviderDisabled: (providerId: string) => S.state.disabled.has(providerId),
  loadValidSubAgents: () => [],
  getPrestreamPhaseMaxPingMs: () => 1000,
}));
vi.mock("../prompts", async (original) => ({
  ...(await original<typeof import("../prompts")>()),
  buildSystemPromptParts: (...args: unknown[]) => {
    const opts = args[8] as { toolTurn?: boolean };
    S.rec("buildSystemPromptParts", args[3], args[7], opts);
    return { staticPrefix: opts.toolTurn ? "TOOL_STATIC|" : "MAIN_STATIC|", dynamicSuffix: "|DYNAMIC" };
  },
  applyModelConstraints: (s: string, model: string) => `${s}+MC(${model})`,
  applyRateLimitRule: (s: string, model: string) => `${s}+RL(${model})`,
}));
vi.mock("../../pil/index.js", async (original) => ({
  ...(await original<typeof import("../../pil/index.js")>()),
  applyPilSuffix: (s: string, _ctx: unknown, hasResponseTools: boolean) => `${s}+PIL(${hasResponseTools})`,
  getResponseToolSet: () => ({}),
}));
vi.mock("../../providers/mcp-vision-bridge.js", async (original) => ({
  ...(await original<typeof import("../../providers/mcp-vision-bridge.js")>()),
  getVisionGuidanceForTextOnly: (model: string) => `[PW:${model}]`,
}));
vi.mock("../../storage/index.js", async (original) => ({
  ...(await original<typeof import("../../storage/index.js")>()),
  logInteraction: (sessionId: string, type: string, payload: { eventSubtype?: string; data?: unknown }) =>
    S.rec(`logInteraction:${type}${payload?.eventSubtype ? `/${payload.eventSubtype}` : ""}`, sessionId, payload?.data),
  getNextMessageSequence: () => {
    if (S.state.seqThrows) throw new Error("SEQ_FIXTURE_FAILURE");
    return 5;
  },
  persistMessageWriteAhead: (sessionId: string, seq: number, role: string) => {
    S.rec("persistMessageWriteAhead", sessionId, seq, role);
    return S.state.writeAheadOk;
  },
  getLastApprovedPlan: (sessionId: string) => {
    S.rec("getLastApprovedPlan", sessionId);
    return S.state.approvedPlan;
  },
}));
vi.mock("../../state/status-bar-store.js", async (original) => ({
  ...(await original<typeof import("../../state/status-bar-store.js")>()),
  statusBarStore: {
    setState: (s: unknown) => S.rec("statusBar.setState", s),
    getState: () => S.state.statusState,
  },
}));
vi.mock("../../state/turn-trace.js", async (original) => ({
  ...(await original<typeof import("../../state/turn-trace.js")>()),
  isDebugEnabled: () => S.state.debug,
}));
vi.mock("../../workflow/flags.js", async (original) => ({
  ...(await original<typeof import("../../workflow/flags.js")>()),
  isFlowNativeEnabled: () => S.state.flowNative,
}));
vi.mock("../should-run-gate.js", () => ({
  shouldRunGate: (_ctx: unknown, readPhase: () => unknown) => {
    S.rec("shouldRunGate", readPhase());
    return S.state.gate;
  },
}));
vi.mock("../../workflow/workflow-engine.js", async (original) => ({
  ...(await original<typeof import("../../workflow/workflow-engine.js")>()),
  readState: () => ({ phase: "fixture-phase" }),
  syncWorkflowContext: (_cwd: string, model: string, depth: string) => S.rec("syncWorkflowContext", model, depth),
}));
vi.mock("../../workflow/loop-host.js", async (original) => ({
  ...(await original<typeof import("../../workflow/loop-host.js")>()),
  getFlowLoopHost: () => ({ ensureHost: (_cwd: string, model: string) => S.rec("ensureHost", model) }),
}));
vi.mock("../../ee/recall-ledger.js", async (original) => ({
  ...(await original<typeof import("../../ee/recall-ledger.js")>()),
  isRecallLedgerEnabled: () => true,
  isRecallNagSuppressed: () => false,
  sessionRecallLedger: {
    takeReminderIds: (sessionId: string | null, max: number) => {
      S.rec("takeReminderIds", sessionId, max);
      return S.state.recallPending;
    },
  },
}));
vi.mock("../session-guidance.js", () => ({
  refreshSessionGuidance: (_c: unknown, content: string | undefined) => S.rec("refreshSessionGuidance", content),
  refreshRecallNag: (_c: unknown, content: string | undefined) =>
    S.rec("refreshRecallNag", content === undefined ? undefined : content.split("\n")[0]),
}));
vi.mock("../../ee/phase-tracker.js", async (original) => ({
  ...(await original<typeof import("../../ee/phase-tracker.js")>()),
  setPhase: (name: string | null) => {
    S.rec("phaseTracker.setPhase", name);
    return S.state.drainedPhase;
  },
  classifyOutcome: () => "pass",
  markAborted: (reason?: string) => S.rec("phaseTracker.markAborted", reason ?? null),
}));
vi.mock("../../ee/phase-outcome.js", () => ({
  fireAndForgetPhaseOutcome: (payload: Record<string, unknown>) =>
    S.rec("fireAndForgetPhaseOutcome", { ...payload, evidence: "<evidence>" }),
}));
vi.mock("../../ee/mistake-detector.js", async (original) => ({
  ...(await original<typeof import("../../ee/mistake-detector.js")>()),
  getMistakeDetector: () => ({
    resetBatch: () => S.rec("mistakeDetector.resetBatch"),
    detectAbort: (reason?: string) => {
      S.rec("mistakeDetector.detectAbort", reason ?? null);
      return S.state.abortEvents;
    },
  }),
}));
vi.mock("../../ee/session-trajectory.js", async (original) => ({
  ...(await original<typeof import("../../ee/session-trajectory.js")>()),
  fireTrajectoryEvent: (e: { kind: string; excerpt: string }) => S.rec("fireTrajectoryEvent", e.kind, e.excerpt),
}));
vi.mock("../../ee/scope.js", async (original) => ({
  ...(await original<typeof import("../../ee/scope.js")>()),
  buildScope: async () => ({ fixture: "scope" }),
}));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    posttool: async (p: { toolName: string; outcome: unknown }) => S.rec("ee.posttool", p.toolName, p.outcome),
  }),
}));
vi.mock("../../ee/client-mode.js", async (original) => ({
  ...(await original<typeof import("../../ee/client-mode.js")>()),
  getCachedEEClientMode: () => ({ mode: "fixture-mode" }),
}));
vi.mock("../compact-request.js", async (original) => ({
  ...(await original<typeof import("../compact-request.js")>()),
  beginCompactionTurn: () => S.rec("beginCompactionTurn"),
}));
vi.mock("../scope-ceiling.js", async (original) => ({
  ...(await original<typeof import("../scope-ceiling.js")>()),
  resetSessionStep: (sessionId: string) => S.rec("resetSessionStep", sessionId),
}));

const { MessageProcessor } = await import("../message-processor.js");
type Deps = import("../message-processor.js").MessageProcessorDeps;

const RECORDED_CONVERSATION = new Set(["append", "removeAt", "restore", "replaceAll"]);

function tagged<T extends (...a: never[]) => unknown>(fn: T, tag: string): T {
  return Object.assign(fn, { tag });
}

/** A deps bag whose every function member records its call (name + summarized args). */
function makeDeps(overrides: Partial<Deps> & { history?: ModelMessage[] } = {}): Deps {
  const { history, ...rest } = overrides;
  const conversation = new ConversationState();
  if (history)
    conversation.restore(
      history,
      history.map(() => null),
    );
  const conversationProxy = new Proxy(conversation, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v === "function" && RECORDED_CONVERSATION.has(String(prop))) {
        return (...args: unknown[]) => {
          S.rec(`conversation.${String(prop)}`, ...args);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  let abortCtrl: AbortController | null = null;
  let planContext: string | null = null;
  let resumeDigest: string | null = null;
  let hookFired = true;
  let cwdNote: string | null = null;
  const base: Deps = {
    get messages() {
      return conversation.view();
    },
    conversation: conversationProxy,
    session: null,
    sessionStore: null,
    bash: {
      getCwd: () => "/fixture/cwd",
      getSandboxMode: () => "off",
      getSandboxSettings: () => ({}),
    } as unknown as BashTool,
    mode: "agent",
    modelId: "model-a",
    providerId: "prov-a" as Deps["providerId"],
    maxToolRounds: 50,
    hardMaxToolRounds: 60,
    batchApi: false,
    permissionMode: "safe",
    schedules: {} as Deps["schedules"],
    sendTelegramFile: null,
    externalAbortContext: null,
    pendingCalls: null,
    councilManager: {
      resolveNonDisabledFallback: async () => {
        S.rec("councilManager.resolveNonDisabledFallback");
        return { modelId: "fallback-model" };
      },
    } as unknown as CouncilManager,
    crossTurnDedup: null,
    readBudget: null,
    priorWarningIdsInSession: new Set(),
    sessionEEGuidance: new Map(),
    flowReady: null,
    getAbortController: () => abortCtrl,
    setAbortController: (c) => {
      abortCtrl = c;
      if (c) S.state.controllers.push(c);
    },
    getSessionStartHookFired: () => hookFired,
    setSessionStartHookFired: (v) => {
      hookFired = v;
    },
    getPlanContext: () => planContext,
    setPlanContext: (v) => {
      planContext = v;
    },
    getResumeDigest: () => resumeDigest,
    setResumeDigest: (v) => {
      resumeDigest = v;
    },
    getActiveRunId: () => null,
    getPendingCwdNote: () => cwdNote,
    setPendingCwdNote: (v) => {
      cwdNote = v;
    },
    setPilActive: () => {},
    setPilEnrichmentDelta: () => {},
    setCurrentCallId: () => {},
    setLastProviderOptionsShape: () => {},
    setLastPromptBreakdown: () => {},
    setCompactedThisTurn: () => {},
    getCompactedThisTurn: () => false,
    getCompactionStats: () => ({ count: 1, totalSaved: 2 }),
    setTurnUserGoalExcerpt: () => {},
    setTurnAssistantReasoning: () => {},
    appendTurnAssistantReasoning: () => {},
    getTurnAssistantReasoning: () => "",
    setPriorWarningIdsInSession: () => {},
    setMessages: (msgs) =>
      conversation.restore(
        msgs,
        msgs.map(() => null),
      ),
    requireProvider: () => tagged(() => null, "session-provider") as unknown as ReturnType<Deps["requireProvider"]>,
    emitSubagentStatus: () => {},
    fireHook: async () => ({
      blocked: false,
      blockingErrors: [],
      preventContinuation: false,
      additionalContexts: [],
      results: [],
      eeMatches: [],
    }),
    consumeBackgroundNotifications: async () => [],
    initOAuthProvider: async () => {},
    buildRecentTurnsSummary: () => "recent-summary",
    estimateProjectSize: () => "small",
    countFilesTouched: () => 3,
    getCompactionSettings: () => ({}) as CompactionSettings,
    compactForContext: async () => false,
    postTurnCompact: async () => {},
    runTask: async () => ({ success: true, output: "" }),
    runDelegation: async () => ({ success: true, output: "" }),
    readDelegation: async () => ({ success: true, output: "" }),
    listDelegations: async () => ({ success: true, output: "" }),
    killDelegation: async () => ({ success: true, output: "" }),
    appendCompletedTurn: () => {},
    discardAbortedTurn: () => {},
    recordUsage: () => {},
    runCouncilV2: async function* () {},
    processMessage: async function* () {},
    processMessageBatchTurn: async function* () {},
    ...rest,
  } as Deps;
  return new Proxy(base, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v === "function" && prop !== "constructor") {
        return (...args: unknown[]) => {
          S.rec(`deps.${String(prop)}`, ...args);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v;
    },
  });
}

const TIMING_KEYS = new Set(["turnStartMs", "duration_ms", "durationMs"]);

/** The engine bag, with live objects reduced to stable markers. */
function maskBag(bag: Record<string, unknown>, deps: Deps): unknown {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, key?: string): unknown => {
    if (key && TIMING_KEYS.has(key) && typeof v === "number") return "<ms>";
    if (v === deps) return "<deps>";
    if (typeof v === "function") return `[fn${(v as { tag?: string }).tag ? ` ${(v as { tag?: string }).tag}` : ""}]`;
    if (v instanceof AbortSignal) return `<signal aborted=${v.aborted}>`;
    if (v && typeof v === "object") {
      if (key === "routerStore") return "<routerStore>";
      if (seen.has(v)) return "<seen>";
      seen.add(v);
      if (Array.isArray(v)) return v.map((x) => walk(x));
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    }
    return v;
  };
  return walk(bag);
}

type Images = Array<{ path: string; mediaType: string; base64: string }>;

async function drive(
  deps: Deps,
  message: string,
  opts: { images?: Images; options?: { retainModel?: boolean; internalActivity?: boolean } } = {},
) {
  const chunks: unknown[] = [];
  let error: string | null = null;
  try {
    for await (const c of new MessageProcessor(deps).run(message, undefined, opts.images, opts.options)) {
      chunks.push(c);
    }
  } catch (err) {
    error = (err as Error).message;
  }
  const bag = S.state.bags[0];
  return {
    chunks,
    error,
    bag: bag ? maskBag(bag, deps) : null,
    log: S.state.log.slice(),
    messages: deps.messages.map((m) => ({
      role: m.role,
      content: typeof m.content === "string" ? m.content : S.short(m.content),
      ...(m.providerOptions ? { providerOptions: m.providerOptions } : {}),
    })),
  };
}

const IMAGE: Images = [{ path: "/img.png", mediaType: "image/png", base64: "AAAA" }];
const SESSION = { id: "sess-1", model: "model-a" } as unknown as Deps["session"];

const FRESH = JSON.stringify(S.state, (_k, v) => (v instanceof Set ? [...v] : v));

beforeEach(() => {
  const fresh = JSON.parse(FRESH) as typeof S.state;
  Object.assign(S.state, fresh, {
    log: [],
    bags: [],
    disabled: new Set<string>(),
    textOnly: new Set<string>(),
    engineRelease: null,
    controllers: [],
  });
});
afterEach(() => {
  S.state.engineRelease?.();
});

describe("MessageProcessor.run characterization (pre-stream path + engine bag)", () => {
  it("baseline: no session, default routing", async () => {
    expect(await drive(makeDeps(), "hello world")).toMatchSnapshot();
  });

  it("session turn: budget flag, PIL telemetry, routed model, write-ahead, guidance, recall nag, debug steps", async () => {
    S.state.debug = true;
    S.state.flowNative = true;
    S.state.gate = true;
    S.state.pilCtx = {
      taskType: "implement",
      intentKind: "task",
      domain: "code",
      confidence: 0.9,
      fallbackReason: "fixture-timeout",
      flowPhase: "build",
      modelDepthTier: "deep",
      layers: [{ name: "l1", applied: true, delta: 1 }],
      metrics: { suffixInstructionTokens: 7, layerTimings: { l1: 1 } },
    };
    S.state.drainedPhase = {
      principleRefs: ["p1"],
      phaseName: "plan",
      endedAt: 10,
      startedAt: 4,
      toolCount: 2,
    };
    S.state.decision = { model: "model-b", reason: "cheapest", taskHash: "th", suggestedModel: "model-s" };
    S.state.recallPending = [{ id: "r1", collection: "c1" }];
    const deps = makeDeps({
      session: SESSION,
      sessionEEGuidance: new Map([["k", { toolName: "bash", message: "m", why: "w", confidence: 0.5 }]]),
    });
    deps.setPendingCwdNote("[cwd changed]");
    deps.setResumeDigest("DIGEST");
    S.state.log.length = 0;
    expect(await drive(deps, "please implement x --budget-rounds 3")).toMatchSnapshot();
  });

  it("continuation phrase rehydrates the persisted approved plan; other phrases clear it", async () => {
    S.state.approvedPlan = "APPROVED_PLAN";
    const deps = makeDeps({ session: SESSION });
    const cont = await drive(deps, "continue");
    expect(cont.log.filter((l) => /PlanContext|getLastApprovedPlan/.test(l))).toMatchInlineSnapshot(`
      [
        "deps.getPlanContext()",
        "deps.getPlanContext()",
        "deps.getPlanContext()",
        "getLastApprovedPlan("sess-1")",
        "deps.setPlanContext("APPROVED_PLAN")",
      ]
    `);
    S.state.log.length = 0;
    const other = await drive(deps, "something new");
    expect(other.log.filter((l) => /PlanContext|getLastApprovedPlan/.test(l))).toMatchInlineSnapshot(`
      [
        "deps.getPlanContext()",
        "deps.getPlanContext()",
        "deps.setPlanContext(null)",
      ]
    `);
  });

  it("orchestrator HALT yields the refusal, never reaches the engine, still cancels the supplement", async () => {
    S.state.decision = { model: "HALT", reason: "cap-exceeded" };
    expect(await drive(makeDeps({ executionRole: "orchestrator" } as Partial<Deps>), "do it")).toMatchSnapshot();
  });

  it("orchestrator router failure propagates; a worker's falls back to the session model", async () => {
    S.state.decision = new Error("ROUTER_DOWN");
    const orch = await drive(makeDeps({ executionRole: "orchestrator" } as Partial<Deps>), "do it");
    expect({ error: orch.error, engine: orch.bag !== null }).toEqual({ error: "ROUTER_DOWN", engine: false });
    S.state.log.length = 0;
    S.state.bags.length = 0;
    expect(await drive(makeDeps(), "do it")).toMatchSnapshot();
  });

  it("disabled session provider: orchestrator throws, worker falls back", async () => {
    S.state.disabled.add("prov-a");
    const orch = await drive(makeDeps({ executionRole: "orchestrator" } as Partial<Deps>), "do it");
    expect(orch.error).toMatch(/orchestrator provider is disabled/);
    expect(orch.bag).toBeNull();
    S.state.log.length = 0;
    expect(await drive(makeDeps(), "do it")).toMatchSnapshot();
  });

  it("re-detected provider: API key builds a factory, OAuth builds a factory, neither falls back", async () => {
    S.state.decision = { model: "model-x", reason: "other-provider" };
    S.state.providerOf = { "model-x": "prov-x" };
    S.state.apiKey = "fx-key";
    const withKey = await drive(makeDeps(), "do it");
    S.state.log.length = 0;
    S.state.bags.length = 0;
    S.state.apiKey = null;
    S.state.oauthToken = "fixture-access";
    const withOAuth = await drive(makeDeps(), "do it");
    S.state.log.length = 0;
    S.state.bags.length = 0;
    S.state.oauthToken = null;
    const neither = await drive(makeDeps(), "do it");
    expect({ withKey, withOAuth, neither }).toMatchSnapshot();
  });

  it("vision native fallback reroutes a text-only model and says so", async () => {
    S.state.textOnly.add("model-a");
    S.state.canHandleImages = false;
    S.state.visionPlan = { strategy: "native_model", fallback: { modelId: "vision-model" } };
    expect(await drive(makeDeps(), "look", { images: IMAGE })).toMatchSnapshot();
  });

  it("vision unavailable: notice on the turn and on history; orchestrator keeps its model", async () => {
    S.state.textOnly.add("model-a");
    S.state.visionPlan = { strategy: "unavailable", notice: "NO_VISION_NOTICE" };
    const history: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "old" },
          { type: "image", image: "BBBB" },
        ] as never,
      },
    ];
    const unavailable = await drive(makeDeps({ history }), "look", { images: IMAGE });
    S.state.log.length = 0;
    S.state.bags.length = 0;
    S.state.visionPlan = { strategy: "native_model", fallback: { modelId: "vision-model" } };
    const orch = await drive(makeDeps({ executionRole: "orchestrator" } as Partial<Deps>), "look", { images: IMAGE });
    expect({ unavailable, orch }).toMatchSnapshot();
  });

  it("vision proxy converts history and turn images; a proxy failure strips them", async () => {
    S.state.textOnly.add("model-a");
    S.state.proxy = "ok";
    const history: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "old" },
          { type: "image", image: "BBBB" },
        ] as never,
      },
    ];
    const ok = await drive(makeDeps({ history }), "look", { images: IMAGE });
    S.state.log.length = 0;
    S.state.bags.length = 0;
    S.state.proxy = "throw";
    const failed = await drive(makeDeps({ history }), "look", { images: IMAGE });
    expect({ ok, failed }).toMatchSnapshot();
  });

  it("SessionStart hook: yields the tagged notice and replaces a prior tagged system message", async () => {
    const deps = makeDeps({
      history: [
        { role: "system", content: "[SessionStart hook output] — old copy" },
        { role: "user", content: "earlier" },
      ],
      fireHook: async (input: unknown) => ({
        blocked: false,
        blockingErrors: [],
        preventContinuation: false,
        additionalContexts:
          (input as { hook_event_name: string }).hook_event_name === "SessionStart" ? ["BRIEFING \u001b[31mred"] : [],
        results: [],
        eeMatches: [],
      }),
    });
    deps.setSessionStartHookFired(false);
    S.state.log.length = 0;
    expect(await drive(deps, "hi")).toMatchSnapshot();
  });

  it("step router phase-2 plan, internal-activity provenance, failed write-ahead", async () => {
    S.state.debug = true;
    S.state.stepDecision = { phase1ModelId: "model-a", phase2ModelId: "model-p2", reason: "samr-fixture" };
    S.state.writeAheadOk = false;
    expect(
      await drive(makeDeps({ session: SESSION }), "work", { options: { internalActivity: true, retainModel: true } }),
    ).toMatchSnapshot();
  });

  it("fail-open arms: OAuth init, SessionStart hook, write-ahead seq lookup; dedup re-serve report", async () => {
    S.state.seqThrows = true;
    const deps = makeDeps({
      session: SESSION,
      initOAuthProvider: async () => {
        throw new Error("OAUTH_FIXTURE_FAILURE");
      },
      fireHook: async () => {
        throw new Error("HOOK_FIXTURE_FAILURE");
      },
      crossTurnDedup: {
        beginTurn: () => S.rec("crossTurnDedup.beginTurn"),
        getStats: () => ({
          hits: 1,
          sameTurnReserves: 2,
          sameTurnReservedChars: 40,
          staleReserves: 1,
          staleReservedChars: 8,
          invalidated: 0,
        }),
      } as unknown as Deps["crossTurnDedup"],
    });
    deps.setSessionStartHookFired(false);
    S.state.log.length = 0;
    expect(await drive(deps, "go")).toMatchSnapshot();
  });

  it("an engine failure propagates after the abort scope is released and the supplement cancelled", async () => {
    S.state.engine = "throw";
    const deps = makeDeps();
    const run = await drive(deps, "boom");
    expect(run.error).toBe("ENGINE_FIXTURE_FAILURE");
    expect(run.log.slice(run.log.indexOf("executeToolEngine()"))).toMatchInlineSnapshot(`
      [
        "executeToolEngine()",
        "deps.getAbortController()",
        "deps.setAbortController(null)",
        "pilSupplement.cancel()",
      ]
    `);
    expect(deps.getAbortController()).toBeNull();
  });

  it("an abort mid-turn fires the veto listener (phase tracker + EE posttool) exactly once", async () => {
    S.state.engine = "hold";
    S.state.abortEvents = [{ toolName: "bash", toolInput: {}, kind: "user-veto", evidence: "e" }];
    const deps = makeDeps();
    const gen = new MessageProcessor(deps).run("long task");
    const first = gen.next();
    await vi.waitFor(() => expect(S.state.engineRelease).not.toBeNull());
    deps.getAbortController()?.abort("user-esc");
    deps.getAbortController()?.abort("again");
    await vi.waitFor(() =>
      expect(S.state.log).toContain('ee.posttool("bash", {"success":false,"mistakeKind":"user-veto","evidence":"e"})'),
    );
    S.state.engineRelease?.();
    await first;
    for await (const _ of gen) {
      /* drain */
    }
    expect(S.state.log.filter((l) => /markAborted|detectAbort|ee\.posttool/.test(l))).toMatchInlineSnapshot(`
      [
        "phaseTracker.markAborted("user-esc")",
        "mistakeDetector.detectAbort("user-esc")",
        "ee.posttool("bash", {"success":false,"mistakeKind":"user-veto","evidence":"e"})",
      ]
    `);
  });

  it("an external abort context is forwarded into the turn's own controller", async () => {
    const external = new AbortController();
    S.state.engine = "hold";
    const deps = makeDeps({
      externalAbortContext: {
        signal: external.signal,
        reason: () => "external-reason",
      } as Deps["externalAbortContext"],
    });
    const gen = new MessageProcessor(deps).run("long task");
    const first = gen.next();
    await vi.waitFor(() => expect(S.state.engineRelease).not.toBeNull());
    const ctrl = deps.getAbortController();
    external.abort();
    expect(ctrl?.signal.aborted).toBe(true);
    expect(ctrl?.signal.reason).toBe("external-reason");
    S.state.engineRelease?.();
    await first;
    for await (const _ of gen) {
      /* drain */
    }
    expect(deps.getAbortController()).toBeNull();
  });

  it("a nested run reuses the owner's controller and never clears it", async () => {
    const deps = makeDeps();
    const owner = new AbortController();
    deps.setAbortController(owner);
    await drive(deps, "nested");
    expect(deps.getAbortController()).toBe(owner);
    expect(S.state.bags[0]?.ownsController).toBe(false);
  });
});

describe("MessageProcessor.run — pre-engine exits release the turn's abort scope", () => {
  /** The controller this turn created, its listeners after the run, and what the NEXT turn sees. */
  async function exitThenNextTurn(deps: Deps, exit: () => Promise<void>) {
    await exit();
    const owned = S.state.controllers[0];
    const after = {
      liveController: deps.getAbortController() !== null,
      vetoListeners: owned ? getEventListeners(owned.signal, "abort").length : -1,
    };
    S.state.decision = null;
    S.state.disabled.clear();
    S.state.bags.length = 0;
    await drive(deps, "next turn");
    return { ...after, nextTurnOwnsController: S.state.bags[0]?.ownsController };
  }

  it("the orchestrator HALT return", async () => {
    S.state.decision = { model: "HALT", reason: "cap-exceeded" };
    const deps = makeDeps({ executionRole: "orchestrator" } as Partial<Deps>);
    expect(
      await exitThenNextTurn(deps, async () => {
        await drive(deps, "do it");
      }),
    ).toEqual({ liveController: false, vetoListeners: 0, nextTurnOwnsController: true });
  });

  it("a pre-engine throw (orchestrator provider disabled)", async () => {
    S.state.disabled.add("prov-a");
    const deps = makeDeps({ executionRole: "orchestrator" } as Partial<Deps>);
    expect(
      await exitThenNextTurn(deps, async () => {
        expect((await drive(deps, "do it")).error).toMatch(/orchestrator provider is disabled/);
      }),
    ).toEqual({ liveController: false, vetoListeners: 0, nextTurnOwnsController: true });
  });

  it("a consumer .return() while paused at the SessionStart notice yield", async () => {
    const deps = makeDeps({
      fireHook: async (input: unknown) => ({
        blocked: false,
        blockingErrors: [],
        preventContinuation: false,
        additionalContexts:
          (input as { hook_event_name: string }).hook_event_name === "SessionStart" ? ["BRIEFING"] : [],
        results: [],
        eeMatches: [],
      }),
    });
    deps.setSessionStartHookFired(false);
    expect(
      await exitThenNextTurn(deps, async () => {
        const gen = new MessageProcessor(deps).run("hi");
        const first = await gen.next();
        expect(first.value).toMatchObject({ type: "content" });
        await gen.return(undefined);
      }),
    ).toEqual({ liveController: false, vetoListeners: 0, nextTurnOwnsController: true });
  });
});
