/**
 * S1b — a dispatch-only step ends the orchestrator turn with no further model
 * call and a host status line; any other tool in that step keeps the model in
 * the loop; MUONROI_END_TURN_AFTER_DISPATCH=0 restores the closing call.
 * Driven through the real Agent → message-processor → tool-engine streamText
 * loop with the offline mock model.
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

  async function run(firstStep: (modelId: string) => StreamChunks, opts: { pendingQuestion?: boolean } = {}) {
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
      persistSession: true,
      permissionMode: "yolo",
    });
    const dispatch = vi
      .spyOn(root as unknown as { runDelegation: () => Promise<unknown> }, "runDelegation")
      .mockResolvedValue({ success: true, output: receipt("calm-teal-owl") });
    const delegations = (root as unknown as { delegations: { ledgerSnapshot: () => Promise<unknown[]> } }).delegations;
    const ledger = vi.spyOn(delegations, "ledgerSnapshot").mockResolvedValue(
      opts.pendingQuestion
        ? [
            {
              id: "quiet-ruby-hare",
              agent: "general",
              description: "worker waiting on main",
              status: "running",
              startedAt: new Date().toISOString(),
              acknowledged: false,
              pendingQuestionId: "q-1",
            },
          ]
        : [],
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
      return {
        text,
        errors: chunks.filter((c) => c.type === "error"),
        modelCalls: handle.model.doStreamCalls.filter((c) => c.tools?.length).length,
        finalizeCalls: finalize.mock.calls.length,
        dispatchCalls: dispatch.mock.calls.length,
        ledgerReads: ledger.mock.calls.length,
        events,
        stored,
      };
    } finally {
      await root.cleanup();
      handle.uninstall();
    }
  }

  const delegateOnly = (modelId: string) =>
    toolCallStream({
      toolCallId: "dispatch-1",
      toolName: "delegate",
      input: { agent: "explore", description: "Repo survey", prompt: "Map the repo layout", modelId },
    });

  it("ends the loop after a step with only a background delegate: no further model call, host status line", async () => {
    const r = await run(delegateOnly);
    expect(r.errors).toEqual([]);
    expect(r.dispatchCalls).toBe(1);
    expect(r.modelCalls).toBe(1);
    expect(r.finalizeCalls).toBe(0);
    expect(r.ledgerReads).toBeGreaterThan(0);
    expect(r.text).not.toContain(CLOSING);
    expect(r.text).toContain("Started in the background: `calm-teal-owl` (explore)");
    expect(r.stored).toContain("Started in the background: `calm-teal-owl` (explore)");
    expect(r.events.some((e) => e.metadata_json.includes('"outcome":"dispatch_only"'))).toBe(true);
  }, 30000);

  it("continues when the step also called read_file", async () => {
    const r = await run((modelId) => [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "dispatch-1",
        toolName: "delegate",
        input: JSON.stringify({ agent: "explore", description: "Repo survey", prompt: "Map the layout", modelId }),
      },
      { type: "tool-call", toolCallId: "read-1", toolName: "read_file", input: JSON.stringify({ path: "notes.txt" }) },
      ...toolCallStream({ toolCallId: "x", toolName: "noop", input: {} }).filter((p) => p.type === "finish"),
    ]);
    expect(r.dispatchCalls).toBe(1);
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
    expect(r.text).not.toContain("Started in the background");
  }, 30000);

  it("continues while an owned worker question is pending", async () => {
    const r = await run(delegateOnly, { pendingQuestion: true });
    expect(r.ledgerReads).toBeGreaterThan(0);
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
    expect(r.text).not.toContain("Started in the background");
  }, 30000);

  it("MUONROI_END_TURN_AFTER_DISPATCH=0 restores the model's closing call", async () => {
    process.env.MUONROI_END_TURN_AFTER_DISPATCH = "0";
    const r = await run(delegateOnly);
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
    expect(r.text).not.toContain("Started in the background");
  }, 30000);

  it("does not end the turn when finished jobs cannot wake the agent (auto-wake off)", async () => {
    process.env.MUONROI_BACKGROUND_AUTOWAKE = "0";
    const r = await run(delegateOnly);
    expect(r.modelCalls).toBe(2);
    expect(r.text).toContain(CLOSING);
  }, 30000);
});
