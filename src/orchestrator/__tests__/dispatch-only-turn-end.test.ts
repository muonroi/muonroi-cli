/**
 * S1b (R30): the orchestrator turn ends host-side only on explicit model
 * intent, a dispatch-only step whose delegate/task call carries endTurn:true.
 * The model's own same-step text is the visible answer (a host status line only
 * when it wrote none). Without endTurn the model gets the next step exactly as
 * before; a non-dispatch tool or a refusal in the step continues; the kill
 * switch never ends early. Driven through the real Agent -> message-processor ->
 * tool-engine streamText loop with the offline mock model.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockModel, type StreamChunks, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import type { ProviderId } from "../../providers/types.js";
import { closeDatabase, getDatabase, getDatabasePath } from "../../storage/db.js";
import { BACKGROUND_WAIT_GUIDANCE, formatDelegationStarted } from "../../utils/background-jobs.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";
import * as finalizer from "../scope-ceiling.js";

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));

const receipt = (id: string) =>
  [
    formatDelegationStarted(id),
    "Agent: explore",
    "isolation=shared (no task file containment)",
    BACKGROUND_WAIT_GUIDANCE,
    `Use \`delegation_read("${id}")\` to retrieve the full result later.`,
  ].join("\n");

const CLOSING = "MODEL_CLOSING_PARAGRAPH";

describe("dispatch-only turn end (S1b)", () => {
  let home: string, cwd: string;
  let prior: Record<string, string | undefined>;
  let priorTui: unknown;
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "dispatch-only-turn-"));
    cwd = process.cwd();
    const env: Record<string, string> = {
      NODE_ENV: "test",
      HOME: home,
      USERPROFILE: home,
      MUONROI_CLI_HOME: join(home, ".muonroi-cli"),
      MUONROI_AUTH_DIR: join(home, "auth"),
      MUONROI_ENV_FILE: join(home, ".env"),
      MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
      MUONROI_DISABLE_GROUNDING_CHECK: "1",
    };
    prior = Object.fromEntries(
      [...Object.keys(env), "MUONROI_END_TURN_AFTER_DISPATCH", "MUONROI_BACKGROUND_AUTOWAKE"].map((k) => [
        k,
        process.env[k],
      ]),
    );
    Object.assign(process.env, env);
    delete process.env.MUONROI_END_TURN_AFTER_DISPATCH;
    delete process.env.MUONROI_BACKGROUND_AUTOWAKE;
    // Ending the turn is only safe when a finished job wakes the TUI agent.
    priorTui = (globalThis as Record<string, unknown>).__muonroiTuiActive;
    (globalThis as Record<string, unknown>).__muonroiTuiActive = true;
    process.chdir(home);
    closeDatabase();
    mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
    writeFileSync(join(home, "notes.txt"), "fixture notes\n");
    expect(getDatabasePath().startsWith(home)).toBe(true);
    await loadCatalog();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    process.chdir(cwd);
    (globalThis as Record<string, unknown>).__muonroiTuiActive = priorTui;
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function run(
    firstStep: (modelId: string) => StreamChunks,
    opts: { refuse?: boolean; wakePoll?: boolean } = {},
  ) {
    const model = MODELS.find((row) => row.tier === "fast" && row.provider && row.supportsClientTools !== false)!;
    vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== model.id);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    settings.saveUserSettings({
      defaultProvider: model.provider as ProviderId,
      peakHourPolicy: { enabled: false },
      mcp: { servers: [] },
    });
    const handle = installMockModel({
      fixture: { autoClassify: true, stream: [firstStep(model.id), textOnlyStream(CLOSING)] },
    });
    const finalize = vi.spyOn(finalizer, "forcedFinalize");
    const root = new Agent("offline-fixture-key", undefined, model.id, 20, {
      executionRole: "orchestrator",
      hasWakePoll: opts.wakePoll !== false,
      persistSession: true,
      permissionMode: "yolo",
    });
    const dispatch = vi
      .spyOn(root as unknown as { runDelegation: () => Promise<unknown> }, "runDelegation")
      .mockResolvedValue(
        opts.refuse
          ? { success: false, output: "Refused: parallel worker limit reached." }
          : { success: true, output: receipt("calm-teal-owl") },
      );
    try {
      const chunks = [];
      for await (const chunk of root.processMessage("Survey the repo layout in the background")) chunks.push(chunk);
      const text = chunks.map((c) => c.content ?? "").join("");
      const sessionId = root.getSessionId()!;
      const events = getDatabase()
        .prepare(
          "select event_type, metadata_json from interaction_logs where session_id=? and event_type='f6_synthesis'",
        )
        .all(sessionId) as Array<{ event_type: string; metadata_json: string }>;
      const stored = JSON.stringify(
        getDatabase().prepare("select message_json from messages where session_id=?").all(sessionId),
      );
      const calls = handle.model.doStreamCalls.filter((c) => c.tools?.length);
      return {
        text,
        errors: chunks.filter((c) => c.type === "error"),
        modelCalls: calls.length,
        secondPrompt: calls[1] ? JSON.stringify(calls[1].prompt) : "",
        finalizeCalls: finalize.mock.calls.length,
        dispatchCalls: dispatch.mock.calls.length,
        events,
        stored,
      };
    } finally {
      await root.cleanup();
      handle.uninstall();
    }
  }

  const UPDATE = "Repo survey is running in the background; I will summarise the layout when it reports back.";
  const finish = toolCallStream({ toolCallId: "x", toolName: "noop", input: {} }).filter((p) => p.type === "finish");
  const delegateCall = (modelId: string, extra: Record<string, unknown> = {}) => ({
    type: "tool-call" as const,
    toolCallId: "dispatch-1",
    toolName: "delegate",
    input: JSON.stringify({
      agent: "explore",
      description: "Repo survey",
      prompt: "Map the repo layout",
      modelId,
      ...extra,
    }),
  });
  const step =
    (opts: { endTurn?: boolean; text?: string; readFile?: boolean }) =>
    (modelId: string): StreamChunks => [
      { type: "stream-start", warnings: [] },
      ...(opts.text
        ? ([
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: opts.text },
            { type: "text-end", id: "t1" },
          ] as StreamChunks)
        : []),
      delegateCall(modelId, opts.endTurn === undefined ? {} : { endTurn: opts.endTurn }),
      ...(opts.readFile
        ? ([
            {
              type: "tool-call",
              toolCallId: "read-1",
              toolName: "read_file",
              input: JSON.stringify({ path: "notes.txt" }),
            },
          ] as StreamChunks)
        : []),
      ...finish,
    ];

  it("endTurn:true on a dispatch-only step: no closing call, the model's same-step text is the answer", async () => {
    const r = await run(step({ endTurn: true, text: UPDATE }));
    expect(r.errors).toEqual([]);
    expect(r.dispatchCalls).toBe(1);
    expect(r.modelCalls).toBe(1);
    expect(r.finalizeCalls).toBe(0);
    expect(r.text).toContain(UPDATE);
    expect(r.text).not.toContain(CLOSING);
    expect(r.text).not.toContain("Started in the background");
    expect(r.stored).toContain(UPDATE);
    expect(r.events.some((e) => e.metadata_json.includes('"outcome":"dispatch_end_turn"'))).toBe(true);
  }, 30000);

  it("endTurn:true with no step text: host status line instead of a closing call", async () => {
    const r = await run(step({ endTurn: true }));
    expect(r.modelCalls).toBe(1);
    expect(r.finalizeCalls).toBe(0);
    expect(r.text).toContain("Started in the background: `calm-teal-owl` (explore)");
    expect(r.stored).toContain("Started in the background: `calm-teal-owl` (explore)");
    expect(r.text).not.toContain(CLOSING);
  }, 30000);

  it("without endTurn the model gets the next step exactly as before (golden)", async () => {
    for (const endTurn of [undefined, false]) {
      const r = await run(step({ endTurn, text: UPDATE }));
      expect(r.modelCalls).toBe(2);
      // The next step sees the launch receipt as the tool result.
      expect(r.secondPrompt).toContain("Delegation started: calm-teal-owl");
      expect(r.text).toContain(UPDATE);
      expect(r.text).toContain(CLOSING);
      expect(r.text).not.toContain("Started in the background");
      expect(r.events.some((e) => e.metadata_json.includes("dispatch_end_turn"))).toBe(false);
    }
  }, 60000);

  it("endTurn:true but the step also called read_file: continues", async () => {
    const r = await run(step({ endTurn: true, text: UPDATE, readFile: true }));
    expect(r.dispatchCalls).toBe(1);
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
  }, 30000);

  it("endTurn:true but the dispatch was refused: continues", async () => {
    const r = await run(step({ endTurn: true, text: UPDATE }), { refuse: true });
    expect(r.dispatchCalls).toBe(1);
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
  }, 30000);

  it("MUONROI_END_TURN_AFTER_DISPATCH=off never ends early, even with endTurn:true", async () => {
    process.env.MUONROI_END_TURN_AFTER_DISPATCH = "off";
    const r = await run(step({ endTurn: true, text: UPDATE }));
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
  }, 30000);

  it("does not end the turn when finished jobs cannot wake the agent (auto-wake off)", async () => {
    process.env.MUONROI_BACKGROUND_AUTOWAKE = "0";
    const r = await run(step({ endTurn: true, text: UPDATE }));
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
  }, 30000);

  it("an agent without a wake poll (headless / Telegram) never ends early, even with endTurn:true", async () => {
    const r = await run(step({ endTurn: true, text: UPDATE }), { wakePoll: false });
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
  }, 30000);
});
