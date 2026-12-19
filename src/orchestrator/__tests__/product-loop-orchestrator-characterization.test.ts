/**
 * product-loop-orchestrator-characterization.test.ts — pins the orchestrator
 * branches of runProductLoopV1 (orchestrator.ts:4222-4300 at b0d48e76; 4251-4297
 * were uncovered) before the flow moves into council-flows.ts (Agent split
 * phase 2, cluster G):
 *
 * - status / abort are answered by the host: content + done, no model turn, and
 *   no abort controller is created;
 * - start hands the model one coordination prompt (goal + autopilot note);
 * - --force-council launches a council first, yields its receipt and appends the
 *   receipt to the coordination prompt;
 * - resume re-arms the autopilot of the open run.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

const GOAL = "Port the parser";

let modelId: string;
let tmp: string;
let cwd: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "product-loop-orch-"));
  cwd = process.cwd();
  process.chdir(tmp);
  agent = new Agent("fixture-key", undefined, modelId, 1, {
    persistSession: false,
    executionRole: "orchestrator" as never,
  });
  vi.spyOn(agent.delegations, "ledgerSnapshot").mockResolvedValue([]);
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
  process.chdir(cwd);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function stubProcessMessage() {
  return vi.spyOn(agent, "processMessage").mockImplementation(async function* () {
    yield { type: "content", content: "coordinating" };
    yield { type: "done" };
  });
}

async function drain(payload: Record<string, unknown>) {
  const chunks: Array<{ type: string; content?: string }> = [];
  for await (const chunk of agent.runProductLoopV1({ flags: { doneThreshold: 90 }, ...payload })) chunks.push(chunk);
  return chunks;
}

describe("runProductLoopV1 for an orchestrator", () => {
  it("status and abort are answered by the host without a model turn or an abort controller", async () => {
    const process = stubProcessMessage();
    const status = vi.spyOn(agent, "renderIdealCoordinationStatus").mockResolvedValue("STATUS\n");
    const abort = vi.spyOn(agent, "abortIdealCoordination").mockResolvedValue("ABORTED\n");

    expect(await drain({ subcommand: "status" })).toEqual([{ type: "content", content: "STATUS\n" }, { type: "done" }]);
    expect(await drain({ subcommand: "abort" })).toEqual([{ type: "content", content: "ABORTED\n" }, { type: "done" }]);

    expect(status).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(process).not.toHaveBeenCalled();
    expect(agent.abortController).toBeNull();
  });

  it("start hands the model one coordination prompt with the goal", async () => {
    const process = stubProcessMessage();

    const chunks = await drain({ subcommand: "start", idea: `  ${GOAL}  ` });

    expect(chunks.map((c) => c.content ?? c.type)).toEqual(["coordinating", "done"]);
    expect(process).toHaveBeenCalledTimes(1);
    const [prompt, , , turnOptions] = process.mock.calls[0]!;
    expect(prompt).toContain("Coordinate the user's /ideal start request");
    expect(prompt).toContain(`User goal (preserve its language and scope):\n${GOAL}`);
    expect(turnOptions).toEqual({ idealAutopilotOwner: true });
    expect(agent.isIdealAutopilotRunning()).toBe(true);
    expect(prompt).toContain("Host autopilot is on");
  });

  it("--force-council launches a council, yields its receipt and appends it to the prompt", async () => {
    const process = stubProcessMessage();
    const council = vi.spyOn(agent, "startCouncil").mockResolvedValue({ success: true, output: "council job c-1" });

    const chunks = await drain({ subcommand: "start", idea: GOAL, flags: { doneThreshold: 90, forceCouncil: true } });

    expect(council).toHaveBeenCalledTimes(1);
    expect(council.mock.calls[0]![0]).toMatchObject({
      topic: GOAL,
      reason: "User explicitly requested --force-council",
    });
    expect(chunks[0]).toEqual({ type: "content", content: "council job c-1" });
    expect(process.mock.calls[0]![0]).toContain(
      "Council launch receipt (consume its durable result; do not poll):\ncouncil job c-1\n",
    );
  });

  it("a failed council launch is yielded as an error and the turn still runs", async () => {
    const process = stubProcessMessage();
    vi.spyOn(agent, "startCouncil").mockResolvedValue({ success: false, error: "no council models" });

    const chunks = await drain({ subcommand: "start", idea: GOAL, flags: { doneThreshold: 90, forceCouncil: true } });

    expect(chunks[0]).toEqual({ type: "error", content: "no council models" });
    expect(process).toHaveBeenCalledTimes(1);
  });

  it("resume re-arms the autopilot of the open run", async () => {
    stubProcessMessage();
    await drain({ subcommand: "start", idea: GOAL });
    agent.yieldIdealAutopilot("user_message");
    expect(agent.isIdealAutopilotRunning()).toBe(false);

    await drain({ subcommand: "resume" });

    expect(agent.isIdealAutopilotRunning()).toBe(true);
  });
});
