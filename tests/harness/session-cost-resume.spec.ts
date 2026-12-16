/**
 * tests/harness/session-cost-resume.spec.ts
 *
 * Resuming a session keeps its cost. Before: `--session` showed "Run $0.00" and
 * nothing else although session 63b5a05fece7 had cost $22.92 incl. detached jobs
 * — the run counter is in-memory and restarts at 0 in every process.
 *
 * Seed (same storage layer the app uses, temp home): one session with $3.00 of
 * usage_events and $0.40 of detached-job spend (cost log row tagged
 * parentSessionId). Resume it: the footer must show "Run $0.00 · Session $3.40".
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup.js";
import { type HarnessContext, spawnHarness } from "./helpers.js";

let home: string;
let sessionId: string;
let harness: HarnessContext | undefined;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "muonroi-session-cost-"));
  for (const k of ["HOME", "USERPROFILE", "MUONROI_CLI_HOME"]) saved[k] = process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // The DB and the cost log both follow MUONROI_CLI_HOME; the spawned TUI reads <cwd>/.muonroi-cli.
  process.env.MUONROI_CLI_HOME = join(home, ".muonroi-cli");
  const { SessionStore } = await import("../../src/storage/sessions.js");
  const { getDatabase, closeDatabase } = await import("../../src/storage/db.js");
  const { appendCostLog } = await import("../../src/usage/cost-log.js");
  closeDatabase();
  const session = new SessionStore(home).createSession("deepseek-v4-flash", "agent", home);
  sessionId = session.id;
  const db = getDatabase();
  db.prepare(
    "INSERT INTO messages (session_id, seq, role, message_json, created_at, status) VALUES (?,1,'user',?,?,'completed')",
  ).run(sessionId, JSON.stringify({ role: "user", content: "earlier prompt" }), new Date().toISOString());
  db.prepare(
    `INSERT INTO usage_events (session_id, source, model, input_tokens, output_tokens, total_tokens, cost_micros, created_at)
     VALUES (?, 'message', 'fixture-model', 1000, 10, 1010, 3000000, ?)`,
  ).run(sessionId, new Date(Date.now() - 5 * 60_000).toISOString());
  closeDatabase();
  await appendCostLog({
    ts: Date.now() - 60_000,
    provider: "fixture-worker-provider",
    model: "fixture-worker-model",
    estimatedUsd: 0.4,
    callsite: "orchestrator.task",
    actualInputTokens: 3001,
    cachedInputTokens: 0,
    actualOutputTokens: 10,
    parentSessionId: sessionId,
    delegationId: "quiet-amber-heron",
  } as never);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  harness = await spawnHarness({
    cwd: home,
    extraArgs: ["--session", sessionId, "--agent-cols", "180", "--agent-rows", "40"],
    env: { MUONROI_EE_BASE_URL: "http://127.0.0.1:1" },
  });
  try {
    await harness.driver.wait_for({ event: "input-ready", timeoutMs: 30_000 });
  } catch (err) {
    console.error(`session-cost-resume: TUI never became input-ready\n${harness.driver.render_visual()}`);
    throw err;
  }
}, 60_000);

afterAll(async () => {
  harness?.proc.kill();
  await new Promise<void>((done) => {
    if (!harness || harness.proc.exitCode !== null || harness.proc.signalCode !== null) done();
    else {
      harness.proc.once("exit", () => done());
      setTimeout(done, 5_000);
    }
  });
  harness?.cleanup();
  bestEffortRemoveSync(home, "tests/harness/session-cost-resume.spec.ts");
});

it("a resumed session shows its total (prior spend + detached jobs) beside the run", async () => {
  const ctx = harness!;
  try {
    await ctx.driver.wait_for({ visualText: "Session $3.40", timeoutMs: 20_000 });
    const visual = ctx.driver.render_visual();
    const line = visual.split("\n").find((l) => l.includes("Session $3.40")) ?? "";
    expect(line).toContain("Run $0.00 · Session $3.40");
  } catch (err) {
    console.error(
      `session-cost-resume failed (session ${sessionId}): ${err instanceof Error ? err.message : String(err)}\n${ctx.driver.render_visual()}`,
    );
    throw err;
  }
}, 60_000);
