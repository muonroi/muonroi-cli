import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLogContext, withLogContext, workerLogEnvironment } from "../log-context.js";
import { appendDiagnostic, appendReportEvent, diagnosticPath, logger, readReportEvents } from "../logger.js";
import { installLoggingHost } from "../logging-host.js";
import { redactor } from "../redactor.js";

let home: string;
const rows = () =>
  fs
    .readFileSync(diagnosticPath(), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(tmpdir(), "cli-diagnostics-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe("application log", () => {
  it("persists headless diagnostics and preserves independent async scopes", async () => {
    const terminal = vi.spyOn(console, "log").mockImplementation(() => {});
    const secret = crypto.randomUUID();
    redactor.enrollSecret(secret);
    await Promise.all(
      ["s1", "s2"].map((sessionId) =>
        withLogContext({ sessionId }, async () => {
          await Promise.resolve();
          logger.info("cli", "work\n" + secret, { ref: sessionId, password: secret });
          withLogContext({ turnId: "t-" + sessionId }, () => logger.file("warn", "ui", "nested", { ref: sessionId }));
        }),
      ),
    );
    expect(getLogContext().sessionId).toBeUndefined();
    expect(terminal).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(diagnosticPath(), "utf8")).not.toContain(secret);
    const records = rows();
    expect(records).toHaveLength(4);
    for (const record of records) {
      expect(record.sessionId).toBe(record.context.ref);
      expect(record.traceId).toBe(getLogContext().traceId);
      expect(record.turnId).toBe(record.message === "nested" ? "t-" + record.sessionId : undefined);
    }
  });

  it("prunes only expired daily files and rolls over at the size limit", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-17T23:59:59.000Z"));
      const dir = path.join(home, "logs");
      fs.mkdirSync(dir);
      const old = path.join(dir, "application-2026-09-03.jsonl.1");
      const keep = path.join(dir, "application-2026-09-04.jsonl");
      const other = path.join(dir, "audit-2026-01-01.jsonl");
      for (const file of [old, keep, other, diagnosticPath()]) fs.writeFileSync(file, "");
      fs.truncateSync(diagnosticPath(), 25 * 1024 * 1024);
      logger.file("info", "cli", "before UTC midnight");
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(other)).toBe(true);
      expect(fs.existsSync(keep)).toBe(true);
      expect(fs.statSync(diagnosticPath() + ".1").size).toBe(25 * 1024 * 1024);
      expect(rows()[0].message).toBe("before UTC midnight");
      vi.advanceTimersByTime(1000);
      logger.file("info", "cli", "next day");
      expect(fs.existsSync(keep)).toBe(false);
      expect(rows()[0].message).toBe("next day");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands only trace and parent turn identifiers to a detached worker", () => {
    const parent = { traceId: "trace-test", turnId: "turn-test", sessionId: "private-session", prompt: "private" };
    expect(withLogContext(parent, workerLogEnvironment)).toEqual({
      MUONROI_LOG_TRACE_ID: "trace-test",
      MUONROI_LOG_PARENT_TURN_ID: "turn-test",
    });
  });

  it("merges all numbered partitions in order and excludes unrelated diagnostics", () => {
    for (let n = 1; n <= 3; n++) {
      appendReportEvent("usage", "cost", { actualInputTokens: n, accessToken: "private-value" });
      if (n < 3) fs.renameSync(diagnosticPath(), diagnosticPath() + "." + n);
    }
    appendDiagnostic("info", "usage", "cost", { actualInputTokens: 99 });
    const events = readReportEvents("usage", "cost", new Date().toISOString().slice(0, 10));
    expect(events).toEqual([1, 2, 3].map((actualInputTokens) => ({ actualInputTokens, accessToken: "[REDACTED]" })));
  });

  it("reports write failure without recursion and recovers after the directory is repaired", () => {
    const warning = vi.spyOn(fs, "writeSync").mockReturnValue(0);
    fs.writeFileSync(path.join(home, "logs"), "");
    expect(appendDiagnostic("error", "cli", "secret details")).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][1]).toContain("[logger] append diagnostic failed");
    expect(warning.mock.calls[0][1]).not.toContain("secret details");
    fs.unlinkSync(path.join(home, "logs"));
    expect(appendDiagnostic("info", "cli", "recovered")).toBe(true);
    expect(rows()[0].message).toBe("recovered");
  });

  it("correlates command names and direct warnings without recording arguments or duplicating logger output", () => {
    const cli = new Command("test");
    const onExit = vi.spyOn(process, "once").mockReturnValue(process);
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("MUONROI_CLI_HOME", path.relative(process.cwd(), home));
    installLoggingHost(cli);
    expect(process.env.MUONROI_CLI_HOME).toBe(home);
    cli.command("check <input>").action(() => {
      console.warn("direct", { apiKey: "private-value" });
      logger.warn("cli", "logged");
    });
    cli.parse(["check", "private-value"], { from: "user" });
    const exit = onExit.mock.calls.find(([event]) => event === "exit")![1];
    exit(0);
    expect(warn).toHaveBeenCalledTimes(2);
    const records = rows();
    expect(records.map((row) => row.message)).toEqual([
      "process.start",
      "command.start",
      "direct",
      "logged",
      "process.end",
    ]);
    expect(records.at(-1)).toMatchObject({ operation: "test check", context: { exitCode: 0 } });
    expect(JSON.stringify(records)).not.toContain("private-value");
  });
});
