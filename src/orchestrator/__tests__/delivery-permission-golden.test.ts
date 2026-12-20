/**
 * Goldens for background delivery and the user permission switch before they move out of
 * orchestrator.ts (phase 4, docs/superpowers/plans/2026-12-20-orchestrator-phase4.md).
 *
 * Delivery: a fresh completion notice replaces its host-compaction stub in place, a plain
 * duplicate is not appended twice, a worker message with no durable owner transcript stays
 * pending (the whole consume fails closed and is logged), a helper child never claims main's
 * notices, and a job the user aborted through /ideal is persisted but does not wake the model.
 * Permission: an unknown mode is refused before any worker is touched, and a user choice made
 * while an /ideal elevation is open survives the elevation's close.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import * as decisionLog from "../../usage/decision-log.js";
import { logger } from "../../utils/logger.js";
import * as settings from "../../utils/settings.js";
import { HOST_COMPACTION_STUB_PREFIX } from "../compaction-budget.js";
import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let modelId: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== modelId);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  agent = new Agent("fixture-key", undefined, modelId, 5, {
    persistSession: false,
    executionRole: "orchestrator" as never,
  });
  vi.spyOn(agent.bash, "consumeExitNotifications").mockResolvedValue([]);
  vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
});

const VERSION = "a".repeat(64);
const notice = (tail: string) =>
  `Background agent complete: \`fixture\`\njobId=job-1\nresultVersion=${VERSION}\n${tail}`;

describe("consumeBackgroundNotifications", () => {
  it("replaces a host-compaction stub of the same completion in place, and fires the Notification hook", async () => {
    const stub = notice(`${HOST_COMPACTION_STUB_PREFIX} 900 chars`);
    const full = notice("full result body");
    agent.getConversationForTest().replaceAll([
      { role: "user", content: "go" },
      { role: "system", content: stub },
      { role: "assistant", content: "waiting" },
    ]);
    vi.spyOn(agent.delegations, "consumeNotifications").mockImplementation(async (persist: AnyAgent) => {
      persist({ message: full });
      return [{ id: "job-1", message: full }];
    });

    const surfaced = await agent.consumeBackgroundNotifications();

    expect(surfaced).toHaveLength(1);
    expect(agent.getMessages()).toEqual([
      { role: "user", content: "go" },
      { role: "system", content: full },
      { role: "assistant", content: "waiting" },
    ]);
    expect(agent.fireHook).toHaveBeenCalledWith({
      hook_event_name: "Notification",
      message: full,
      session_id: undefined,
      cwd: agent.getCwd(),
    });
  });

  it("does not append a completion that is already in the conversation", async () => {
    const full = notice("full result body");
    agent.getConversationForTest().replaceAll([{ role: "system", content: full }]);
    vi.spyOn(agent.delegations, "consumeNotifications").mockImplementation(async (persist: AnyAgent) => {
      persist({ message: full });
      return [{ id: "job-1", message: full }];
    });
    await agent.consumeBackgroundNotifications();
    expect(agent.getMessages()).toEqual([{ role: "system", content: full }]);
  });

  it("process notices (no id) are persisted by the loop and surfaced", async () => {
    vi.spyOn(agent.delegations, "consumeNotifications").mockResolvedValue([]);
    agent.bash.consumeExitNotifications.mockResolvedValue(["Process 42 exited with code 0"]);
    expect(await agent.consumeBackgroundNotifications()).toEqual(["Process 42 exited with code 0"]);
    expect(agent.getMessages()).toEqual([{ role: "system", content: "Process 42 exited with code 0" }]);
  });

  it("a worker message without a durable owner transcript fails the consume closed and is logged", async () => {
    const error = vi.spyOn(logger, "error");
    vi.spyOn(agent.delegations, "consumeNotifications").mockImplementation(async (persist: AnyAgent) => {
      persist({ message: "[worker-message:m-1] kind=question", messageId: "m-1" });
      return [];
    });
    expect(await agent.consumeBackgroundNotifications()).toEqual([]);
    expect(agent.getMessages()).toEqual([]);
    expect(error).toHaveBeenCalledWith("orchestrator", "Background notification delivery failed", {
      sessionId: undefined,
      error: "Error: Worker message delivery requires a durable owner transcript; message remains pending.",
    });
  });

  it("a helper child leaves main's notices unclaimed", async () => {
    const consume = vi.spyOn(agent.delegations, "consumeNotifications");
    agent._helperParentSessionId = "parent-1";
    agent.session = { id: "child-1" };
    expect(await agent.consumeBackgroundNotifications()).toEqual([]);
    expect(consume).not.toHaveBeenCalled();
    agent.session = null;
    agent._helperParentSessionId = null;
  });

  it("a job aborted through /ideal is kept in the transcript but not surfaced, once", async () => {
    const full = notice("cancelled by user");
    vi.spyOn(agent.delegations, "consumeNotifications").mockImplementation(async (persist: AnyAgent) => {
      persist({ message: full });
      return [{ id: "job-1", message: full }];
    });
    agent.ideal.abortedIdealJobIds.add("job-1");
    expect(await agent.consumeBackgroundNotifications()).toEqual([]);
    expect(agent.getMessages()).toEqual([{ role: "system", content: full }]);
    expect(agent.ideal.abortedIdealJobIds.has("job-1")).toBe(false);
  });
});

describe("setPermissionModeFromUser", () => {
  it("refuses an unknown mode before touching workers or the decision log", async () => {
    const workers = vi.spyOn(agent.delegations, "setPermissionMode");
    const log = vi.spyOn(decisionLog, "appendDecisionLog");
    await expect(agent.setPermissionModeFromUser("root")).rejects.toThrow("Invalid user permission mode.");
    expect(workers).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(agent.effectivePermissionMode).toBe("safe");
  });

  it("a user choice made inside an /ideal elevation survives the elevation's close", async () => {
    const workers = vi.spyOn(agent.delegations, "setPermissionMode").mockResolvedValue(3);
    const log = vi.spyOn(decisionLog, "appendDecisionLog").mockResolvedValue(undefined);
    agent.beginAutonomousElevation();
    expect(agent.effectivePermissionMode).toBe("auto-edit");

    expect(await agent.setPermissionModeFromUser("yolo")).toBe(3);

    expect(workers).toHaveBeenCalledWith("yolo");
    expect(log).toHaveBeenCalledWith({
      ts: expect.any(Number),
      sessionId: undefined,
      kind: "permission-mode",
      taken: true,
      reason: "Explicit user permission selection",
      meta: { previous: "auto-edit", mode: "yolo", workersUpdated: 3 },
    });
    agent.endAutonomousElevation();
    expect(agent.effectivePermissionMode).toBe("yolo");
  });
});

describe("turn delivery watermark and host acknowledgement", () => {
  it("acknowledges the turn's watermark and every delegation_read answered by a later assistant step", async () => {
    vi.spyOn(agent.delegations, "consumeNotifications").mockResolvedValue([]);
    vi.spyOn(agent.delegations, "currentDeliverySeq").mockReturnValue(41);
    const ack = vi.spyOn(agent.delegations, "acknowledgeProcessed").mockResolvedValue(["job-1"]);
    const file = vi.spyOn(logger, "file");
    expect(await agent.consumeNotificationsForTurn()).toEqual([]);
    const cutoff = agent._turnDeliveryCutoff;
    expect(typeof cutoff).toBe("string");

    const read = (value: unknown) => ({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "r", toolName: "delegation_read", output: { type: "text", value } }],
    });
    agent.acknowledgeProcessedResults([
      read("first result"),
      { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "bash", output: { value: "no" } }] },
      read({ structured: true }),
      { role: "assistant", content: "done" },
      read("after the last assistant step"),
    ]);
    expect(ack).toHaveBeenCalledWith(41, ["first result", '{"structured":true}'], cutoff);
    await vi.waitFor(() =>
      expect(file).toHaveBeenCalledWith("info", "orchestrator", "Host-acknowledged processed results", {
        acked: ["job-1"],
      }),
    );
  });

  it("logs a failed acknowledgement, and never acknowledges off main or inside a helper child", async () => {
    const warn = vi.spyOn(logger, "warn");
    const ack = vi.spyOn(agent.delegations, "acknowledgeProcessed").mockRejectedValueOnce(new Error("locked"));
    agent.acknowledgeProcessedResults([]);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("orchestrator", "Host acknowledgement of processed results failed", {
        error: "Error: locked",
      }),
    );
    ack.mockClear();
    agent._helperParentSessionId = "parent-1";
    agent.session = { id: "child-1" };
    agent.acknowledgeProcessedResults([]);
    agent.session = null;
    agent._helperParentSessionId = null;
    vi.stubEnv("MUONROI_BACKGROUND_CHILD", "1");
    agent.acknowledgeProcessedResults([]);
    vi.unstubAllEnvs();
    expect(ack).not.toHaveBeenCalled();
  });

  it("a failing Notification hook is logged, not thrown", async () => {
    agent.fireHook.mockRejectedValue(new Error("hook crashed"));
    const warn = vi.spyOn(logger, "warn");
    vi.spyOn(agent.delegations, "consumeNotifications").mockResolvedValue([]);
    agent.bash.consumeExitNotifications.mockResolvedValue(["Process 1 exited"]);
    expect(await agent.consumeBackgroundNotifications()).toEqual(["Process 1 exited"]);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("orchestrator", "Background notification hook failed", {
        error: "Error: hook crashed",
      }),
    );
  });
});

describe("elevation bookkeeping", () => {
  it("an unbalanced close is logged and leaves the mode and depth alone", () => {
    const error = vi.spyOn(logger, "error");
    agent.endAutonomousElevation();
    expect(error).toHaveBeenCalledWith("orchestrator", "endAutonomousElevation called with no open elevation scope", {
      permissionMode: "safe",
    });
    agent.beginAutonomousElevation();
    expect(agent.effectivePermissionMode).toBe("auto-edit");
    agent.endAutonomousElevation();
    expect(agent.effectivePermissionMode).toBe("safe");
  });
});
