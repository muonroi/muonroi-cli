import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSecurityAudit, runUsageReport } from "../../cli/usage-report.js";
import { appendPilLog, listPilLogDates, readPilLog } from "../../pil/budget-log.js";
import { appendCostLog, readCostLog, setCostLogAttribution } from "../../usage/cost-log.js";
import { appendDecisionLog, listDecisionLogDates, readDecisionLog } from "../../usage/decision-log.js";
import { integrationHealth, recordIntegrationHealth } from "../../utils/integration-health.js";
import { diagnosticPath } from "../../utils/logger.js";
import { logInteraction } from "../interaction-log.js";

const insert = vi.fn();
vi.mock("../db.js", () => ({ getDatabase: () => ({ prepare: () => ({ run: insert }) }) }));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cli-projections-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  insert.mockReset();
});
afterEach(() => {
  setCostLogAttribution(null);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function records(dir = home) {
  const lines = readFileSync(diagnosticPath(dir), "utf8");
  expect(lines).not.toContain("private fixture");
  return lines
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("diagnostic projections", () => {
  it("joins interactions, PIL and health observations without copying user or tool content", async () => {
    const sessionId = "session-1";
    const day = new Date().toISOString().slice(0, 10);
    logInteraction(sessionId, "tool_call", {
      eventSubtype: "read",
      inputTokens: 6,
      data: { argsPreview: "private fixture" },
    });
    await appendPilLog({
      ts: Date.now(),
      sessionId,
      rawChars: 1,
      enrichedChars: 2,
      totalDeltaChars: 1,
      taskType: null,
      domain: null,
      confidence: 0.5,
      fallbackReason: null,
      totalMs: 2,
      intentDetection: null,
      layers: [{ name: "context", durationMs: 1, charsBefore: 1, charsAfter: 2, charsDelta: 1 }],
    });
    recordIntegrationHealth({ component: "shell", check: "ready", status: "degraded", detail: "check degraded" });

    expect(records()).toMatchObject([
      {
        namespace: "interaction",
        message: "tool_call",
        sessionId,
        context: { eventSubtype: "read", usage: { input: 6 } },
      },
      { namespace: "pil", message: "budget", sessionId, context: { totalMs: 2 } },
      { namespace: "integration", message: "health", level: "warn", context: { status: "degraded" } },
    ]);
    expect(insert.mock.calls[0][7]).toContain("private fixture");
    expect(await readPilLog(day)).toMatchObject([{ layers: [{ name: "context", charsDelta: 1 }] }]);
    expect(await listPilLogDates()).toContain(day);
    expect(existsSync(join(home, "pil"))).toBe(false);
    expect(existsSync(join(home, "usage"))).toBe(false);
    expect(integrationHealth().observations).toBe(1);
  });

  it("honors the explicit home and preserves worker attribution and decision details in their own reports", async () => {
    const dir = join(home, "alternate");
    const worker = { parentSessionId: "parent", delegationId: "delegation" };
    setCostLogAttribution(worker);
    const pending = appendCostLog(
      { ts: Date.now(), model: "model", provider: "provider", estimatedUsd: 0.2, actualInputTokens: 7 },
      dir,
    );
    setCostLogAttribution(null);
    await pending;
    await appendDecisionLog(
      { ts: Date.now(), sessionId: "parent", kind: "scope-gate", taken: false, reason: "external" },
      dir,
    );
    expect(existsSync(diagnosticPath(home))).toBe(false);
    expect(records(dir)).toMatchObject([
      { namespace: "usage", message: "cost", ...worker, context: { actualInputTokens: 7, estimatedUsd: 0.2 } },
      { namespace: "usage", message: "decision", sessionId: "parent", context: { kind: "scope-gate", taken: false } },
    ]);
    expect(await readCostLog(undefined, dir)).toMatchObject([worker]);
    expect(await readDecisionLog(undefined, dir)).toMatchObject([{ reason: "external" }]);
    expect(existsSync(join(dir, "usage"))).toBe(false);
  });

  it("combines legacy and current records on migration day without writing to the old files", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const path = join(home, "usage", "decision-log-" + day + ".jsonl");
    mkdirSync(join(home, "usage"));
    const old = JSON.stringify({ ts: 1, kind: "scope-gate", taken: false, reason: "legacy" }) + "\n";
    writeFileSync(path, old);
    await appendDecisionLog({ ts: 2, kind: "scope-gate", taken: true, reason: "current" });
    expect(readFileSync(path, "utf8")).toBe(old);
    expect(await listDecisionLogDates()).toEqual([day]);
    expect(await readDecisionLog(day)).toMatchObject([{ reason: "legacy" }, { reason: "current" }]);
    expect(records()).toMatchObject([{ kind: "report", namespace: "usage", message: "decision" }]);
  });

  it("aggregates migration-day spend once and skips days with only unrelated diagnostics", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const legacy = join(home, "usage");
    mkdirSync(legacy);
    const cost = {
      ts: Date.now(),
      provider: "provider",
      model: "model",
      callsite: "probe",
      estimatedUsd: 0.25,
      actualInputTokens: 11,
      cachedInputTokens: 5,
    };
    writeFileSync(join(legacy, "cost-log-" + day + ".jsonl"), JSON.stringify(cost) + "\n");
    await appendCostLog({ ...cost, estimatedUsd: 0.5 });
    writeFileSync(
      diagnosticPath(home, new Date(Date.now() + 86400000)),
      JSON.stringify({ kind: "report", namespace: "pil", message: "budget", context: {} }) + "\n",
    );
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await runUsageReport({ source: "cost-log", json: true });
      await runSecurityAudit({ json: true });
      const expected = [{ key: "probe", calls: 2, usd: 0.75, inTok: 22, cachedTok: 10 }];
      expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject(expected);
      expect(JSON.parse(String(stdout.mock.calls[1][0])).topCost).toMatchObject(expected);
    } finally {
      stdout.mockRestore();
    }
  });

  it("retains errors and reports a failed SQLite insert once", () => {
    insert.mockImplementation(() => {
      throw new Error("SQLite unavailable");
    });
    logInteraction("session-2", "error", { data: { message: "private fixture" } });
    logInteraction("session-2", "tool_result");
    expect(records()).toMatchObject([
      { sessionId: "session-2", level: "error", message: "error" },
      {
        sessionId: "session-2",
        level: "warn",
        context: { operation: "insert", error: { message: "SQLite unavailable" } },
      },
      { sessionId: "session-2", message: "tool_result" },
    ]);
  });
});
