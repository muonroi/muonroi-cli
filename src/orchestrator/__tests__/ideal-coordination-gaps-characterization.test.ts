/**
 * ideal-coordination-gaps-characterization.test.ts — pins the `/ideal`
 * coordination paths that no test reached at b0d48e76 (orchestrator.ts:1841-2076,
 * 70/105 statements), before they move into an IdealCoordinator (Agent split
 * phase 2, cluster C). Everything is driven through public Agent methods, so the
 * tests survive the move unchanged.
 *
 * - session-less agent: the run record lives in memory; deliverableReport is null;
 * - /ideal abort: a worker that does not stop leaves the aborted set (its later
 *   notice wakes the model), a stopped worker's notice is swallowed once;
 * - /ideal status and abort when the worker ledger cannot be read;
 * - a non-orchestrator agent never runs the autopilot;
 * - deliverableReport with a session: inputs handed to collectDeliverableReport,
 *   an unreadable run record, and a failing measurement.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../deliverable-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../deliverable-gate.js")>();
  return { ...actual, collectDeliverableReport: vi.fn(actual.collectDeliverableReport) };
});

import { loadCatalog, MODELS } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import * as transcript from "../../storage/transcript.js";
import * as deliverableGate from "../deliverable-gate.js";
import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

const PINNED_CLI_HOME = process.env.MUONROI_CLI_HOME;
const GOAL = "Port the parser";

let modelId: string;
let tmpHome: string;
let cwd: string;
let prevHome: string | undefined;
let prevProfile: string | undefined;
const agents: AnyAgent[] = [];

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
});

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-ideal-gaps-"));
  cwd = process.cwd();
  process.chdir(tmpHome);
  prevHome = process.env.HOME;
  prevProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.MUONROI_CLI_HOME = path.join(tmpHome, ".muonroi-cli");
  closeDatabase();
  getDatabase();
});

afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.cleanup();
  vi.restoreAllMocks();
  vi.mocked(deliverableGate.collectDeliverableReport).mockClear();
  closeDatabase();
  process.chdir(cwd);
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevProfile;
  if (PINNED_CLI_HOME === undefined) delete process.env.MUONROI_CLI_HOME;
  else process.env.MUONROI_CLI_HOME = PINNED_CLI_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function newAgent(opts: { persistSession: boolean; executionRole?: string }): AnyAgent {
  const agent: AnyAgent = new Agent("fixture-key", undefined, modelId, 1, {
    persistSession: opts.persistSession,
    executionRole: (opts.executionRole ?? "orchestrator") as never,
  });
  vi.spyOn(agent, "processMessage").mockImplementation(async function* () {
    yield { type: "content", content: "coordinating" };
  });
  agents.push(agent);
  return agent;
}

async function drain(gen: AsyncGenerator<{ type: string; content?: string }>): Promise<string> {
  let text = "";
  for await (const chunk of gen) if (chunk.type === "content") text += chunk.content ?? "";
  return text;
}

const ideal = (agent: AnyAgent, subcommand: string, idea?: string) =>
  drain(agent.runProductLoopV1({ subcommand, ...(idea ? { idea } : {}), flags: { doneThreshold: 90 } }));

const job = (id: string, status: "running" | "complete", startedAt: string) => ({
  id,
  agent: "general",
  description: `job ${id}`,
  status,
  startedAt,
  acknowledged: false,
});

/** A worker notice the delegation manager hands back on the next poll. */
function queueNotice(agent: AnyAgent, id: string) {
  vi.spyOn(agent.delegations, "consumeNotifications").mockResolvedValueOnce([{ id, message: `[worker ${id}] done` }]);
}

describe("session-less /ideal coordination", () => {
  it("keeps the run in memory: status reports it, abort closes it", async () => {
    const agent = newAgent({ persistSession: false });
    expect(agent.getSessionId()).toBeFalsy();
    vi.spyOn(agent.delegations, "ledgerSnapshot").mockResolvedValue([]);

    await ideal(agent, "start", GOAL);
    expect(await ideal(agent, "status")).toContain(`Goal: ${GOAL}`);
    await ideal(agent, "abort");
    expect(await ideal(agent, "status")).toContain("No /ideal run has been started in this session.");
  });

  it("deliverableReport is null without a session", async () => {
    const agent = newAgent({ persistSession: false });
    await ideal(agent, "start", GOAL);

    expect(await agent.deliverableReport()).toBeNull();
    expect(deliverableGate.collectDeliverableReport).not.toHaveBeenCalled();
  });

  it("a worker that does not stop leaves the aborted set, so its later notice still wakes the model", async () => {
    const agent = newAgent({ persistSession: false });
    await ideal(agent, "start", GOAL);
    const during = new Date(Date.now() + 1_000).toISOString();
    vi.spyOn(agent.delegations, "ledgerSnapshot").mockResolvedValue([job("w-stuck", "running", during)]);
    const kill = vi.spyOn(agent.delegations, "kill").mockResolvedValue({ success: false, output: "still alive" });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});

    const text = await ideal(agent, "abort");

    expect(kill.mock.calls.map((c) => c[0])).toEqual(["w-stuck"]);
    expect(text).toContain("w-stuck");
    expect(text).toContain("still alive");
    queueNotice(agent, "w-stuck");
    expect(await agent.consumeBackgroundNotifications()).toEqual(["[worker w-stuck] done"]);
    warn.mockRestore();
  });

  it("a stopped worker's notice is swallowed once, then delivered normally", async () => {
    const agent = newAgent({ persistSession: false });
    await ideal(agent, "start", GOAL);
    const during = new Date(Date.now() + 1_000).toISOString();
    vi.spyOn(agent.delegations, "ledgerSnapshot").mockResolvedValue([job("w-ok", "running", during)]);
    vi.spyOn(agent.delegations, "kill").mockResolvedValue({ success: true, output: "killed" });

    expect(await ideal(agent, "abort")).toContain("Stopped 1 worker(s): w-ok");
    queueNotice(agent, "w-ok");
    expect(await agent.consumeBackgroundNotifications()).toEqual([]);
    queueNotice(agent, "w-ok");
    expect(await agent.consumeBackgroundNotifications()).toEqual(["[worker w-ok] done"]);
  });

  it("status and abort report an unreadable worker ledger; abort then stops nothing", async () => {
    const agent = newAgent({ persistSession: false });
    await ideal(agent, "start", GOAL);
    vi.spyOn(agent.delegations, "ledgerSnapshot").mockRejectedValue(new Error("ledger locked"));
    const kill = vi.spyOn(agent.delegations, "kill");

    expect(await ideal(agent, "status")).toBe("/ideal status: cannot read the worker ledger: ledger locked\n");
    expect(await ideal(agent, "abort")).toBe(
      "/ideal abort: cannot read the worker ledger, nothing was stopped: ledger locked\n",
    );
    expect(kill).not.toHaveBeenCalled();
  });
});

describe("non-orchestrator agents never run the /ideal autopilot", () => {
  it("afterTurn is none, running is false, yield is a no-op", async () => {
    const agent = newAgent({ persistSession: false, executionRole: "infrastructure" });

    expect(await agent.idealAutopilotAfterTurn({ outcome: "completed" })).toEqual({ action: "none" });
    expect(agent.isIdealAutopilotRunning()).toBe(false);
    expect(() => agent.yieldIdealAutopilot("user_message")).not.toThrow();
  });
});

describe("deliverableReport with a session", () => {
  it("measures the run's goal since its start, with the workers' written paths", async () => {
    const agent = newAgent({ persistSession: true });
    await ideal(agent, "start", GOAL);
    const run = transcript.getLastIdealRun(agent.getSessionId())!;
    const written = vi.spyOn(agent.delegations, "writtenPaths").mockResolvedValue(["src/a.ts"]);
    const report = { refusals: [], facts: {} };
    vi.mocked(deliverableGate.collectDeliverableReport).mockReturnValueOnce(report as never);

    expect(await agent.deliverableReport()).toBe(report);

    expect(written).toHaveBeenCalledWith(run.startedAt);
    const input = vi.mocked(deliverableGate.collectDeliverableReport).mock.calls[0]![0];
    expect(input.goalTexts).toEqual([GOAL]);
    expect(input.sinceIso).toBe(run.startedAt);
    expect(input.writtenPaths).toEqual(["src/a.ts"]);
    expect(input.cwd).toBe(agent.bash.getCwd());
  });

  it("an unreadable run record is logged and the report falls back to the session start", async () => {
    const agent = newAgent({ persistSession: true });
    await ideal(agent, "start", GOAL);
    vi.spyOn(transcript, "getLastIdealRun").mockImplementation(() => {
      throw new Error("db locked");
    });
    vi.spyOn(agent.delegations, "writtenPaths").mockResolvedValue([]);

    // No run record and an empty ledger: nothing to measure the deliverable against.
    expect(await agent.deliverableReport()).toBeNull();
    expect(deliverableGate.collectDeliverableReport).not.toHaveBeenCalled();
  });

  it("a failing measurement is logged and yields null", async () => {
    const agent = newAgent({ persistSession: true });
    await ideal(agent, "start", GOAL);
    vi.spyOn(agent.delegations, "writtenPaths").mockRejectedValue(new Error("registry gone"));

    expect(await agent.deliverableReport()).toBeNull();
    expect(deliverableGate.collectDeliverableReport).not.toHaveBeenCalled();
  });
});
