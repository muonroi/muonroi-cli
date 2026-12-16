import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listDiagnosticDays, readDiagnosticEvents } from "../../utils/logger.js";
import { writeSubagentDebug } from "../stream-runner.js";

describe("opt-in shared diagnostics", () => {
  let home: string;
  let legacy: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "subagent-dbg-"));
    legacy = join(home, "old.log");
    vi.stubEnv("MUONROI_CLI_HOME", home);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([true, false])("writes only to the shared file with legacy path set: %s", (override) => {
    vi.stubEnv("MUONROI_SUBAGENT_DEBUG_LOG", override ? legacy : undefined);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeSubagentDebug(true, "first", { token: "hidden" });
    writeSubagentDebug(true, "second");
    const records = readDiagnosticEvents("orchestrator.subagent", listDiagnosticDays()[0]);
    expect(records.map((r) => r.message)).toEqual(["first", "second"]);
    expect(JSON.stringify(records)).not.toContain("hidden");
    expect(existsSync(legacy)).toBe(false);
    expect(stderr).not.toHaveBeenCalled();
  });

  it("stays silent when disabled, including with a legacy destination", () => {
    vi.stubEnv("MUONROI_SUBAGENT_DEBUG_LOG", legacy);
    writeSubagentDebug(false, "nope");
    expect(listDiagnosticDays()).toEqual([]);
    expect(existsSync(legacy)).toBe(false);
  });

  it("routes heartbeat metrics into the same stream", async () => {
    vi.stubEnv("MUONROI_HEARTBEAT_DEBUG", legacy);
    const { heartbeatDebug } = await import("../../ui/heartbeat-debug.js");
    heartbeatDebug("timer-probe", "timer");
    expect(readDiagnosticEvents("ui.heartbeat", listDiagnosticDays()[0])[0]?.context).toMatchObject({
      component: "timer-probe",
      kind: "timer",
    });
    expect(existsSync(legacy)).toBe(false);
  });
});
