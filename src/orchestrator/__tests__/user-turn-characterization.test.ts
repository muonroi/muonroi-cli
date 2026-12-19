/**
 * Characterization of `Agent.processMessage`'s turn sequencing (route, /ideal entry,
 * fork/resume, watched run, auto-commit, absorb, main acceptance, post-turn /ideal)
 * before it is split into one-job modules (docs/superpowers/plans/2026-12-19-agent-phase3.md).
 *
 * The MessageProcessor is replaced by a scripted fake so each test drives exactly one
 * arm; storage, classifier and compaction are mocked by path like
 * sub-session-delegation.test.ts, so the same mocks keep applying after the move.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockModel, textOnlyStream } from "../../agent-harness/mock-model.js";
import { loadCatalog } from "../../models/registry.js";
import { IDEAL_LOOP_DEFAULTS } from "../../product-loop/loop-defaults.js";
import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import * as flags from "../../workflow/flags.js";
import { type AbortContext, createAbortContext } from "../abort.js";
import * as autoCommit from "../auto-commit.js";
import { Agent } from "../orchestrator.js";

const PARENT = "session-parent";
const CHILD = "session-child";
const MODEL = "deepseek-v4-flash";

type ScriptCtx = { deps: any; userMessage: string; opts: any };

const h = vi.hoisted(() => ({
  classify: vi.fn(),
  relatedness: vi.fn(),
  deliberateCompact: vi.fn(),
  dbPrepare: vi.fn(),
  loadLatestCompaction: vi.fn(),
  getNextMessageSequence: vi.fn(() => 1),
  appendCompaction: vi.fn(),
  loadTranscriptState: vi.fn(),
  loadSessionChainTranscriptState: vi.fn(),
  appendMessages: vi.fn((_id: string, msgs: unknown[]) => msgs.map((_m, i) => i + 100)),
  markMessageCompleted: vi.fn(),
  logInteraction: vi.fn(),
  markLatestPendingMessageErrored: vi.fn(),
  persisted: new Map<string, { messages: any[]; seqs: number[] }>(),
  sessionModels: new Map<string, string | undefined>(),
  runs: [] as Array<{ sessionId?: string; modelId?: string; userMessage: string; acceptance: boolean }>,
  script: null as null | ((ctx: { deps: any; userMessage: string; opts: any }) => AsyncGenerator<any, void, unknown>),
  transcriptFns: () => ({
    loadLatestCompaction: (...args: any[]) => h.loadLatestCompaction(...args),
    getNextMessageSequence: (...args: any[]) => (h.getNextMessageSequence as any)(...args),
    appendCompaction: (...args: any[]) => h.appendCompaction(...args),
    loadTranscriptState: (...args: any[]) => h.persisted.get(args[0]) ?? h.loadTranscriptState(...args),
    appendMessages: (...args: any[]) => (h.appendMessages as any)(...args),
    markMessageCompleted: (...args: any[]) => h.markMessageCompleted(...args),
    buildChatEntries: vi.fn(() => []),
    getLastTodoWriteArgs: vi.fn(() => null),
    loadTranscript: vi.fn(() => []),
  }),
}));

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, wrapLanguageModel: ({ model }: { model: unknown }) => model };
});

vi.mock("../../pil/llm-classify.js", () => ({
  classifySubSessionAction: (...args: any[]) => h.classify(...args),
  classifySubSessionRelatedness: (...args: any[]) => h.relatedness(...args),
}));

vi.mock("../../flow/compaction/index.js", () => ({
  deliberateCompact: (...args: any[]) => h.deliberateCompact(...args),
}));

vi.mock("../../storage/db.js", () => ({
  getDatabase: () => ({ prepare: (...args: any[]) => h.dbPrepare(...args) }),
}));

vi.mock("../../storage/transcript.js", () => h.transcriptFns());

vi.mock("../../storage/index.js", () => ({
  ...h.transcriptFns(),
  loadSessionChainTranscriptState: (...args: any[]) => h.loadSessionChainTranscriptState(...args),
  appendSystemMessage: vi.fn(() => 0),
  getSessionTotalTokens: vi.fn(() => ({ inputTokens: 0, outputTokens: 0 })),
  getSessionChainInfos: vi.fn(() => []),
  loadRawTranscript: vi.fn(() => []),
  persistApprovedPlan: vi.fn(),
  sessionUsedFlowWorkflow: vi.fn(() => false),
  logInteraction: (...args: any[]) => h.logInteraction(...args),
  markLatestPendingMessageErrored: (...args: any[]) => h.markLatestPendingMessageErrored(...args),
  recordUsageEvent: vi.fn(),
  SessionStore: class {
    private session(id: string) {
      return {
        id,
        workspaceId: "workspace-1",
        model: h.sessionModels.has(id) ? h.sessionModels.get(id) : MODEL,
        mode: "agent",
        cwdAtStart: process.cwd(),
        cwdLast: process.cwd(),
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }
    getWorkspace() {
      return { id: "workspace-1", rootPath: process.cwd() };
    }
    openSession() {
      return this.session(PARENT);
    }
    createSession() {
      return this.session(CHILD);
    }
    getRequiredSession(id: string) {
      return this.session(id);
    }
    getSessionKind() {
      return "conversation";
    }
    linkChild() {}
    touchSession() {}
    setMode() {}
    setStatus() {}
    setModel() {}
    setTitle() {}
    getLatestSession() {
      return null;
    }
    getSessionById() {
      return null;
    }
  },
}));

vi.mock("../message-processor.js", () => ({
  MessageProcessor: class {
    constructor(private deps: any) {}
    run(userMessage: string, _observer: unknown, _images: unknown, opts: any) {
      h.runs.push({
        sessionId: this.deps.session?.id,
        modelId: this.deps.modelId,
        userMessage,
        acceptance: !!opts?.retainModel,
      });
      return (h.script ?? defaultScript)({ deps: this.deps, userMessage, opts });
    }
  },
}));

/** Main answers directly; a helper persists one deliverable; main's acceptance answers. */
async function* defaultScript({ deps, userMessage, opts }: ScriptCtx): AsyncGenerator<any, void, unknown> {
  if (opts?.retainModel) {
    const answer = { role: "assistant", content: "MAIN_ACCEPTED" };
    deps.appendCompletedTurn({ role: "user", content: userMessage }, [answer]);
    yield { type: "content", content: "MAIN_ACCEPTED" };
    yield { type: "done" };
    return;
  }
  if (deps.session?.id === CHILD) {
    yield* helperDeliverable(deps);
    return;
  }
  yield { type: "content", content: "DIRECT_ANSWERED" };
  yield { type: "done" };
}

async function* helperDeliverable(deps: any): AsyncGenerator<any, void, unknown> {
  const out = [{ role: "assistant", content: "HELPER_RESULT" }];
  deps.conversation.appendMany(out);
  h.persisted.set(CHILD, { messages: out, seqs: [100] });
  yield { type: "content", content: "helper prose" };
}

function newAgent(executionRole: "infrastructure" | "orchestrator" = "infrastructure", extra: object = {}): Agent {
  const agent = new Agent("sk-dummy", undefined, MODEL, undefined, {
    persistSession: true,
    executionRole,
    session: PARENT,
    ...extra,
  });
  agent.getConversationForTest().clear();
  return agent;
}

async function drain(gen: AsyncGenerator<StreamChunk, void, unknown>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of gen) chunks.push(chunk);
  return chunks;
}

const route = (action: string) => h.classify.mockResolvedValue({ action, confidence: 0.9, reason: "test" });
const contents = (chunks: StreamChunk[], type: string) =>
  chunks.filter((c) => c.type === type).map((c) => c.content ?? "");
const loopRan = (agent: Agent, impl?: () => AsyncGenerator<StreamChunk, void, unknown>) =>
  vi.spyOn(agent, "runProductLoopV1").mockImplementation(
    (impl ??
      async function* () {
        yield { type: "content", content: "LOOP_RAN" } as StreamChunk;
      }) as any,
  );

describe("user turn characterization", () => {
  let uninstall: (() => void) | null = null;

  beforeAll(async () => {
    await loadCatalog();
  });

  beforeEach(() => {
    process.env.MUONROI_FORCE_ROUTING_CLASSIFY = "1";
    vi.clearAllMocks();
    h.persisted.clear();
    h.sessionModels.clear();
    h.runs.length = 0;
    h.script = null;
    h.relatedness.mockResolvedValue({ related: true, confidence: 0.9 });
    h.deliberateCompact.mockResolvedValue({ summary: "Compact summary", tokensBeforeCompress: 100 });
    h.dbPrepare.mockReturnValue({ run: () => ({ changes: 1 }), get: () => undefined, all: () => [] });
    h.loadTranscriptState.mockReturnValue({ messages: [{ role: "user", content: "Hello parent" }], seqs: [1] });
    h.loadSessionChainTranscriptState.mockReturnValue({ messages: [], seqs: [] });
    const mock = installMockModel({ fixture: { stream: textOnlyStream("unused") } });
    uninstall = () => mock.uninstall();
  });

  afterEach(() => {
    delete process.env.MUONROI_FORCE_ROUTING_CLASSIFY;
    vi.restoreAllMocks();
    uninstall?.();
  });

  describe("routing", () => {
    it("ENTER_IDEAL with NL entry on streams the product loop and skips the ordinary turn", async () => {
      route("ENTER_IDEAL");
      vi.spyOn(flags, "isIdealNlEntryEnabled").mockReturnValue(true);
      const agent = newAgent();
      const loop = loopRan(agent);

      const chunks = await drain(agent.processMessage("build what we discussed"));

      expect(chunks[0]).toMatchObject({ type: "toast", toastLevel: "info" });
      expect(contents(chunks, "content")).toEqual(["LOOP_RAN"]);
      expect(loop).toHaveBeenCalledWith(
        { subcommand: "start", idea: "build what we discussed", flags: { ...IDEAL_LOOP_DEFAULTS } },
        { observer: undefined },
      );
      expect(h.runs).toEqual([]);
    });

    it("ENTER_IDEAL dispatch failure falls through to the ordinary main turn", async () => {
      route("ENTER_IDEAL");
      vi.spyOn(flags, "isIdealNlEntryEnabled").mockReturnValue(true);
      const error = vi.spyOn(logger, "error");
      const agent = newAgent();
      loopRan(agent, async function* () {
        yield* [];
        throw new Error("loop exploded");
      });

      const chunks = await drain(agent.processMessage("build it"));

      expect(contents(chunks, "content")).toEqual(["DIRECT_ANSWERED"]);
      expect(h.runs.map((r) => r.sessionId)).toEqual([PARENT]);
      expect(error).toHaveBeenCalledWith(
        "orchestrator",
        "ENTER_IDEAL dispatch failed — falling back to normal turn",
        expect.anything(),
      );
    });

    it("ENTER_IDEAL with NL entry off is routed as a sub-session task", async () => {
      route("ENTER_IDEAL");
      vi.spyOn(flags, "isIdealNlEntryEnabled").mockReturnValue(false);
      const agent = newAgent();
      const loop = loopRan(agent);

      await drain(agent.processMessage("build it"));

      expect(loop).not.toHaveBeenCalled();
      expect(h.runs.map((r) => [r.sessionId, r.acceptance])).toEqual([
        [CHILD, false],
        [PARENT, true],
      ]);
    });

    it("a tool-heavy previous turn escalates DIRECT_ANSWER to a sub-session, except for the orchestrator", async () => {
      route("DIRECT_ANSWER");
      const worker = newAgent();
      (worker as any)._lastTurnToolChars = 50_000_000;
      await drain(worker.processMessage("analyze everything"));
      expect(h.runs[0]?.sessionId).toBe(CHILD);

      h.runs.length = 0;
      const main = newAgent("orchestrator");
      (main as any)._lastTurnToolChars = 50_000_000;
      await drain(main.processMessage("analyze everything"));
      expect(h.runs.map((r) => r.sessionId)).toEqual([PARENT]);
    });

    it("a failing classifier falls back to DIRECT_ANSWER and logs the failure", async () => {
      h.classify.mockRejectedValueOnce(new Error("router down"));
      const error = vi.spyOn(logger, "error");
      const agent = newAgent();

      const chunks = await drain(agent.processMessage("hello"));

      expect(contents(chunks, "content")).toEqual(["DIRECT_ANSWERED"]);
      expect(h.runs.map((r) => r.sessionId)).toEqual([PARENT]);
      expect(error).toHaveBeenCalledWith(
        "orchestrator",
        "Routing classification failed, falling back to DIRECT_ANSWER",
        expect.objectContaining({ error: expect.any(Error) }),
      );
    });

    it("a classifier that rejects after abort is logged as cancelled and the turn aborts", async () => {
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      h.classify.mockImplementationOnce(
        (_m: unknown, _p: unknown, _c: unknown, signal: AbortSignal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("classifier saw abort")), { once: true });
            entered();
          }),
      );
      const debug = vi.spyOn(logger, "debug");
      const error = vi.spyOn(logger, "error");
      const agent = newAgent();

      const pending = agent.processMessage("cancel me").next();
      await ready;
      agent.abort();

      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(debug).toHaveBeenCalledWith("orchestrator", "Routing classification cancelled", {
        error: "classifier saw abort",
      });
      expect(error).not.toHaveBeenCalledWith(
        "orchestrator",
        "Routing classification failed, falling back to DIRECT_ANSWER",
        expect.anything(),
      );
      expect(h.runs).toEqual([]);
      expect((agent as any).abortController).toBeNull();
    });

    it("only a top-level turn forgets the steering messages of an earlier request", async () => {
      route("DIRECT_ANSWER");
      const seen: string[][] = [];
      h.script = async function* () {
        seen.push([...(agent as any)._steersInFlight]);
        yield { type: "done" };
      };
      const agent = newAgent();

      (agent as any)._steersInFlight = ["stale"];
      await drain(agent.processMessage("top level"));

      const owner = new AbortController();
      (agent as any)._steersInFlight = ["stale"];
      (agent as any).abortController = owner;
      await drain(agent.processMessage("nested"));

      expect(seen).toEqual([[], ["stale"]]);
      expect((agent as any).abortController).toBe(owner);
    });
  });

  describe("post-turn enter_ideal", () => {
    const requestIdeal = () => {
      route("DIRECT_ANSWER");
      h.script = async function* ({ deps }) {
        deps.enterIdeal("idea from the tool");
        yield { type: "done" };
      };
    };

    it("dispatches the product loop after the turn and clears the request", async () => {
      requestIdeal();
      vi.spyOn(flags, "isIdealToolEntryEnabled").mockReturnValue(true);
      const agent = newAgent();
      const loop = loopRan(agent);

      const chunks = await drain(agent.processMessage("let's build"));

      expect(loop).toHaveBeenCalledWith(
        { subcommand: "start", idea: "idea from the tool", flags: { ...IDEAL_LOOP_DEFAULTS } },
        { observer: undefined },
      );
      expect(chunks.slice(-2)).toEqual([
        expect.objectContaining({ type: "toast", toastLevel: "info" }),
        { type: "content", content: "LOOP_RAN" },
      ]);
      expect((agent as any)._pendingEnterIdeal).toBeNull();
    });

    it("with tool entry off the request is dropped, not dispatched", async () => {
      requestIdeal();
      vi.spyOn(flags, "isIdealToolEntryEnabled").mockReturnValue(false);
      const agent = newAgent();
      const loop = loopRan(agent);

      await drain(agent.processMessage("let's build"));

      expect(loop).not.toHaveBeenCalled();
      expect((agent as any)._pendingEnterIdeal).toBeNull();
    });

    it("a failed dispatch is logged and surfaced as a warning toast", async () => {
      requestIdeal();
      vi.spyOn(flags, "isIdealToolEntryEnabled").mockReturnValue(true);
      const error = vi.spyOn(logger, "error");
      const agent = newAgent();
      loopRan(agent, async function* () {
        yield* [];
        throw new Error("loop exploded");
      });

      const chunks = await drain(agent.processMessage("let's build"));

      expect(chunks.at(-1)).toEqual({
        type: "toast",
        toastLevel: "warn",
        content: "Không thể vào /ideal — vui lòng chạy /ideal thủ công.",
      });
      expect(error).toHaveBeenCalledWith("orchestrator", "enter_ideal dispatch failed", {
        error: expect.any(Error),
      });
    });
  });

  describe("auto-commit", () => {
    const enable = (result: Promise<autoCommit.AutoCommitResult>) => {
      route("DIRECT_ANSWER");
      vi.spyOn(autoCommit, "isAutoCommitEnabled").mockReturnValue(true);
      const snapshot = vi.spyOn(autoCommit, "snapshotDirtyPaths").mockResolvedValue(new Set(["dirty.ts"]));
      const commit = vi.spyOn(autoCommit, "maybeAutoCommitTurn").mockReturnValue(result);
      return { snapshot, commit };
    };
    const autoLines = (chunks: StreamChunk[]) => contents(chunks, "content").filter((c) => c.includes("Auto-commit"));

    it("reports a commit with the dirty-before snapshot of the turn's cwd", async () => {
      const { commit } = enable(Promise.resolve({ committed: true, fileCount: 2, sha: "abc1234" }));
      const agent = newAgent();
      const cwd = (agent as any).bash.getCwd();

      const chunks = await drain(agent.processMessage("change files"));

      expect(commit).toHaveBeenCalledWith({ cwd, dirtyBefore: new Set(["dirty.ts"]), userMessage: "change files" });
      expect(autoLines(chunks)).toEqual([
        `\n✓ Auto-committed 2 file(s) → abc1234 (${autoCommit.AUTO_COMMIT_ATTRIBUTION})\n`,
      ]);
    });

    it("always shows an outside-run-root refusal, with or without detail", async () => {
      enable(Promise.resolve({ committed: false, reason: "outside-run-root", detail: "target is elsewhere" }));
      const chunks = await drain(newAgent().processMessage("change files"));
      expect(autoLines(chunks)).toEqual(["\n⚠ Auto-commit REFUSED — target is elsewhere\n"]);

      enable(Promise.resolve({ committed: false, reason: "outside-run-root" }));
      const bare = await drain(newAgent().processMessage("change files"));
      expect(autoLines(bare)).toEqual(["\n⚠ Auto-commit REFUSED — commit target is outside this run's directory.\n"]);
    });

    it("stays silent for other non-commits and logs an unexpected failure", async () => {
      enable(Promise.resolve({ committed: false, reason: "nothing-to-commit" }));
      expect(autoLines(await drain(newAgent().processMessage("noop")))).toEqual([]);

      const error = vi.spyOn(logger, "error");
      enable(Promise.reject(new Error("git exploded")));
      const chunks = await drain(newAgent().processMessage("noop"));
      expect(autoLines(chunks)).toEqual([]);
      expect(contents(chunks, "content")).toEqual(["DIRECT_ANSWERED"]);
      expect(error).toHaveBeenCalledWith("orchestrator", "auto-commit unexpected failure", {
        error: expect.any(Error),
      });
    });

    it("never runs for the orchestrator role", async () => {
      const { snapshot, commit } = enable(Promise.resolve({ committed: true, fileCount: 1, sha: "x" }));
      await drain(newAgent("orchestrator").processMessage("change files"));
      expect(snapshot).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    });
  });

  describe("external abort forwarding to the helper", () => {
    const helperSeesAbort = (ctx: AbortContext) => {
      route("SPAWN_SUB_SESSION");
      const seen: Array<{ aborted?: boolean; reason?: unknown }> = [];
      h.script = async function* ({ deps }) {
        if (deps.session?.id === CHILD) {
          if (ctx.signal.aborted === false) ctx.abort("late stop");
          const signal = deps.getAbortController()?.signal;
          seen.push({ aborted: signal?.aborted, reason: signal?.reason });
          yield* helperDeliverable(deps);
          return;
        }
        yield* defaultScript({ deps, userMessage: "", opts: { retainModel: true } });
      };
      return seen;
    };

    it("an already-aborted context aborts the helper before it runs and skips acceptance", async () => {
      const ctx = createAbortContext();
      ctx.abort("user stop");
      const seen = helperSeesAbort(ctx);
      const agent = newAgent("infrastructure", { abortContext: ctx });

      await drain(agent.processMessage("delegate this"));

      expect(seen).toEqual([{ aborted: true, reason: "user stop" }]);
      expect(h.runs.map((r) => r.sessionId)).toEqual([CHILD]);
      expect((agent as any).abortController).toBeNull();
    });

    it("a later abort is forwarded once and the listener is removed after the turn", async () => {
      const ctx = createAbortContext();
      const add = vi.spyOn(ctx.signal, "addEventListener");
      const remove = vi.spyOn(ctx.signal, "removeEventListener");
      const seen = helperSeesAbort(ctx);
      const agent = newAgent("infrastructure", { abortContext: ctx });

      await drain(agent.processMessage("delegate this"));

      expect(seen).toEqual([{ aborted: true, reason: "late stop" }]);
      const forwarded = add.mock.calls.find((c) => c[0] === "abort" && (c[2] as any)?.once === true)?.[1];
      expect(forwarded).toBeTypeOf("function");
      expect(remove).toHaveBeenCalledWith("abort", forwarded);
      expect(h.runs.map((r) => r.sessionId)).toEqual([CHILD]);
      expect((agent as any).abortController).toBeNull();
    });
  });
});
