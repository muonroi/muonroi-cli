/**
 * Orchestrator wiring for the session total (real SQLite + real job files in a
 * temp home): `--session` resume seeds it asynchronously, a consumed detached-job
 * completion notice adds the job's spend, a new session restarts it at the run.
 * Before: resuming session 63b5a05fece7 showed $0.00 although it had cost $22.92.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog } from "../../models/registry.js";
import { __resetStatusBarStoreForTests, statusBarStore } from "../../state/status-bar-store.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { SessionStore } from "../../storage/sessions.js";
import { appendMessages } from "../../storage/transcript.js";
import { appendCostLog } from "../../usage/cost-log.js";
import { completeDelegation, type StoredDelegation } from "../delegations.js";
import { Agent } from "../orchestrator.js";

const MODEL = "deepseek-v4-flash";
const ENV_KEYS = ["HOME", "USERPROFILE", "MUONROI_CLI_HOME", "MUONROI_BACKGROUND_CHILD"] as const;
const savedEnv: Record<string, string | undefined> = {};
let tmpHome: string;

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-session-cost-resume-"));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.MUONROI_CLI_HOME = path.join(tmpHome, ".muonroi-cli");
  delete process.env.MUONROI_BACKGROUND_CHILD;
  closeDatabase();
  getDatabase();
  __resetStatusBarStoreForTests();
});

afterEach(() => {
  closeDatabase();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** A prior process's session with $2.50 of usage_events and $0.40 of detached-job spend. */
async function seedPriorSession(): Promise<string> {
  const cwd = process.cwd();
  const session = new SessionStore(cwd).createSession(MODEL, "agent", cwd);
  appendMessages(session.id, [
    { role: "user", content: "Ship the docs engine" },
    { role: "assistant", content: "Dispatched a worker." },
  ]);
  getDatabase()
    .prepare(
      `INSERT INTO usage_events (session_id, source, model, input_tokens, output_tokens, total_tokens, cost_micros, created_at)
       VALUES (?, 'message', ?, 1000, 10, 1010, 2500000, ?)`,
    )
    .run(session.id, MODEL, new Date(Date.now() - 5 * 60_000).toISOString());
  await workerCostRow(session.id, "job-prior", 0.4, 3001);
  return session.id;
}

function workerCostRow(parentSessionId: string, delegationId: string, usd: number, inputTokens: number) {
  return appendCostLog({
    ts: Date.now() - 1_000,
    provider: "fixture-worker-provider",
    model: "fixture-worker-model",
    estimatedUsd: usd,
    callsite: "orchestrator.task",
    actualInputTokens: inputTokens,
    cachedInputTokens: 0,
    actualOutputTokens: 10,
    parentSessionId,
    delegationId,
  } as never);
}

function writeJob(owner: string, id: string): string {
  const cwd = process.cwd();
  const base =
    path
      .basename(cwd)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project";
  // Same derivation as delegations.ts getProjectId (registry scope = session.cwdAtStart).
  const hash = createHash("sha1").update(cwd).digest("hex").slice(0, 10);
  const dir = path.join(process.env.MUONROI_CLI_HOME!, "delegations", `${base}-${hash}`);
  fs.mkdirSync(dir, { recursive: true });
  const jobPath = path.join(dir, `${id}.json`);
  const record: StoredDelegation = {
    id,
    agent: "general",
    description: "Wave 2: docs engine",
    prompt: "fixture",
    cwd,
    model: "fixture",
    sandboxMode: "off",
    maxToolRounds: 1,
    maxTokens: 1,
    status: "running",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    outputPath: path.join(dir, `${id}.md`),
    parentSessionId: owner,
    pid: process.pid,
  };
  fs.writeFileSync(jobPath, JSON.stringify(record));
  return jobPath;
}

describe("session total on resume", () => {
  it("--session resume seeds prior usage + detached-job spend without blocking construction", async () => {
    const id = await seedPriorSession();
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, {
      persistSession: true,
      session: id,
      ownsSessionCost: true,
    });
    // Seeding is deferred: construction returns before it runs.
    expect(statusBarStore.getState().session_total_usd).toBeUndefined();
    await vi.waitFor(() => expect(statusBarStore.getState().session_total_usd).toBeCloseTo(2.9, 10), {
      timeout: 5_000,
    });
    expect(statusBarStore.getState().detached_usd).toBeCloseTo(0.4, 10);
    expect(statusBarStore.getState().session_usd).toBe(0);
    expect(agent.getSessionId()).toBe(id);
  });

  it("a consumed completion notice adds the finished job's spend", async () => {
    const id = await seedPriorSession();
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, {
      persistSession: true,
      session: id,
      ownsSessionCost: true,
    });
    await vi.waitFor(() => expect(statusBarStore.getState().session_total_usd).toBeCloseTo(2.9, 10), {
      timeout: 5_000,
    });
    const jobPath = writeJob(id, "quiet-amber-heron");
    await workerCostRow(id, "quiet-amber-heron", 0.6, 3002);
    await completeDelegation(jobPath, "Docs engine shipped.");

    const notices = await agent.consumeBackgroundNotifications();
    expect(notices.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(statusBarStore.getState().detached_usd).toBeCloseTo(1.0, 10), { timeout: 5_000 });
    expect(statusBarStore.getState().session_total_usd).toBeCloseTo(3.5, 10);
  });

  it("a new session restarts the total at the run counter", async () => {
    const id = await seedPriorSession();
    const agent = new Agent("sk-dummy", undefined, MODEL, undefined, {
      persistSession: true,
      session: id,
      ownsSessionCost: true,
    });
    await vi.waitFor(() => expect(statusBarStore.getState().session_total_usd).toBeCloseTo(2.9, 10), {
      timeout: 5_000,
    });
    agent.startNewSession();
    expect(statusBarStore.getState().session_total_usd).toBe(0);
    expect(statusBarStore.getState().detached_usd).toBe(0);
  });

  it("a brand-new session (no --session) starts equal to the run, so the UI shows Run only", () => {
    new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true, ownsSessionCost: true });
    expect(statusBarStore.getState().session_total_usd).toBe(0);
  });
});

describe("only the primary agent owns the session total", () => {
  const rec = (agent: Agent, usage: Record<string, number>) =>
    // biome-ignore lint/suspicious/noExplicitAny: recordUsage is private; it is the seam every loop calls.
    (agent as any).recordUsage(usage, "message", MODEL, null);

  async function seededOwner(): Promise<string> {
    const id = await seedPriorSession();
    new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true, session: id, ownsSessionCost: true });
    await vi.waitFor(() => expect(statusBarStore.getState().session_total_usd).toBeCloseTo(2.9, 10), {
      timeout: 5_000,
    });
    return id;
  }

  it("a second in-process agent (Telegram-like, no --session) neither resets nor adds to it", async () => {
    await seededOwner();
    const other = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true });
    rec(other, { inputTokens: 1_000_000, outputTokens: 1_000 });
    other.startNewSession();
    await new Promise((r) => setTimeout(r, 50));
    // The run counter is this process's spend (Telegram included); the session total is the owner's.
    expect(statusBarStore.getState().session_total_usd).toBeCloseTo(2.9, 10);
    expect(statusBarStore.getState().detached_usd).toBeCloseTo(0.4, 10);
  });

  it("a second agent resuming ITS session does not replace the total, nor mix in its detached jobs", async () => {
    await seededOwner();
    const otherId = await seedPriorSession();
    const other = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true, session: otherId });
    const jobPath = writeJob(otherId, "steady-ivory-panda");
    await workerCostRow(otherId, "steady-ivory-panda", 0.7, 3003);
    await completeDelegation(jobPath, "Done.");
    expect((await other.consumeBackgroundNotifications()).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(statusBarStore.getState().session_total_usd).toBeCloseTo(2.9, 10);
    expect(statusBarStore.getState().detached_usd).toBeCloseTo(0.4, 10);
  });

  it("the owner's own usage still grows the total", async () => {
    await seededOwner();
    const owner = new Agent("sk-dummy", undefined, MODEL, undefined, { persistSession: true, ownsSessionCost: true });
    const before = statusBarStore.getState();
    rec(owner, { inputTokens: 1_000_000, outputTokens: 1_000 });
    const after = statusBarStore.getState();
    const runDelta = after.session_usd - before.session_usd;
    expect(runDelta).toBeGreaterThan(0);
    expect(after.session_total_usd! - before.session_total_usd!).toBeCloseTo(runDelta, 10);
  });
});
