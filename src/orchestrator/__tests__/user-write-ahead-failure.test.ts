/**
 * A failed user-message write-ahead must not drop the user row.
 *
 * message-processor computes `userWriteAheadSeq` and calls
 * `persistMessageWriteAhead`, which logs SQL errors and returns. Before the
 * fix the seq stayed set even when the INSERT failed, so
 * `appendCompletedTurn` took the "already persisted" branch: it inserted only
 * the assistant reply and called `markMessageCompleted` on a row that did not
 * exist. On resume the session showed an answer with no question.
 *
 * This drives a real turn (real SQLite, mocked model) and makes only the
 * write-ahead INSERT throw once.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { installMockModel, textOnlyStream } from "../../agent-harness/mock-model.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));

it("keeps the user row when the write-ahead INSERT fails", async () => {
  await loadCatalog();
  const chosen = MODELS.find(
    (row) =>
      row.tier === "premium" &&
      row.provider &&
      row.contextWindow >= 128000 &&
      row.supportsClientTools !== false &&
      !row.id.startsWith("claude"),
  );
  if (!chosen) throw new Error("No eligible non-Claude catalog fixture");
  const cwd = process.cwd();
  const home = mkdtempSync(join(tmpdir(), "user-write-ahead-failure-"));
  const env = {
    HOME: home,
    USERPROFILE: home,
    MUONROI_CLI_HOME: home,
    MUONROI_AUTH_DIR: join(home, "auth"),
    MUONROI_ENV_FILE: join(home, ".env"),
    MUONROI_FLOW_NATIVE: "0",
    MUONROI_SILENT_ROTATION_THRESHOLD: "10000000",
    MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  // Everything after the env snapshot runs inside the try, so a setup failure
  // still restores cwd and env (and whatever else was set up) in the finally.
  let handle: ReturnType<typeof installMockModel> | undefined;
  let agent: Agent | undefined;
  let db: ReturnType<typeof getDatabase> | undefined;
  let realPrepare: ReturnType<typeof getDatabase>["prepare"] | undefined;
  try {
    Object.assign(process.env, env);
    process.chdir(home);
    closeDatabase();
    mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
    writeFileSync(
      join(home, ".muonroi-cli/settings.json"),
      JSON.stringify({ routerSubSessions: false, peakHourPolicy: { enabled: false } }),
    );
    vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== chosen.id);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    handle = installMockModel({ fixture: { autoClassify: true, stream: [textOnlyStream("ANSWER_ROW")] } });
    agent = new Agent("fixture-key", undefined, chosen.id, 5, {
      executionRole: "orchestrator",
      persistSession: true,
      permissionMode: "yolo",
    });
    db = getDatabase();
    const unwrapped = db.prepare.bind(db);
    realPrepare = unwrapped;
    let injected = 0;
    (db as { prepare: typeof unwrapped }).prepare = ((sql: string) => {
      if (injected === 0 && /INSERT OR IGNORE INTO messages/.test(sql) && /'pending'/.test(sql)) {
        injected++;
        throw new Error("SQLITE_BUSY: simulated write-ahead failure");
      }
      return unwrapped(sql);
    }) as typeof unwrapped;
    for await (const chunk of agent.processMessage("QUESTION_ROW what is two plus two")) {
      expect(chunk.type).not.toBe("error");
    }
    expect(injected).toBe(1);
    const rows = unwrapped(
      "SELECT seq, role, status, message_json FROM messages WHERE session_id = ? ORDER BY seq",
    ).all(agent.getSessionId()!) as Array<{ seq: number; role: string; status: string; message_json: string }>;
    const userIdx = rows.findIndex((r) => r.role === "user" && r.message_json.includes("QUESTION_ROW"));
    const answerIdx = rows.findIndex((r) => r.role === "assistant" && r.message_json.includes("ANSWER_ROW"));
    const summary = JSON.stringify(rows.map((r) => ({ seq: r.seq, role: r.role, status: r.status })));
    expect(userIdx, `user row missing from persisted history: ${summary}`).toBeGreaterThanOrEqual(0);
    expect(answerIdx, `answer must directly follow the question: ${summary}`).toBe(userIdx + 1);
    expect(rows[answerIdx]!.seq).toBe(rows[userIdx]!.seq + 1);
    expect(rows[userIdx]!.status).toBe("completed");
  } finally {
    if (db && realPrepare) (db as { prepare: typeof realPrepare }).prepare = realPrepare;
    if (agent) {
      try {
        await agent.cleanup();
      } catch (err) {
        console.error(`[user-write-ahead-failure] agent cleanup failed: ${(err as Error)?.message}`);
      }
    }
    handle?.uninstall();
    closeDatabase();
    vi.restoreAllMocks();
    process.chdir(cwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}, 30000);
