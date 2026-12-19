/**
 * F7 — a detached/sessionless council must not insert interaction_logs rows
 * under a fake session id ("unknown": FOREIGN KEY constraint failed) and must
 * not lose the row either: it goes to the JSONL application log (the sink the
 * detached workers already use), tagged with parentSessionId / delegationId.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { logInteraction } = vi.hoisted(() => ({ logInteraction: vi.fn() }));
vi.mock("../../storage/index.js", () => ({ logInteraction }));

import { readFileSync as readSrc } from "node:fs";
import { setLogHostContext } from "../../utils/log-context.js";
import { readReportEvents } from "../../utils/logger.js";
import { logCouncilInteraction } from "../interaction-sink.js";
import { runCouncilSourceFiles } from "./council-index-source.js";
import { DEBATE_SOURCE_FILES } from "./debate-source.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "council-sink-"));
  logInteraction.mockReset();
});
afterEach(() => {
  setLogHostContext({ parentSessionId: undefined, delegationId: undefined });
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const day = () => new Date().toISOString().slice(0, 10);

describe("F7 — logCouncilInteraction", () => {
  it("sessionless: no DB insert, row lands in the JSONL sink findable by delegationId", () => {
    setLogHostContext({ parentSessionId: "parent-1", delegationId: "brisk-amber-fox" });
    logCouncilInteraction(
      undefined,
      "council",
      { eventSubtype: "debate_complete", durationMs: 12, data: { topic: "t", roundCount: 2 } },
      { home },
    );
    expect(logInteraction).not.toHaveBeenCalled();
    const rows = readReportEvents<Record<string, unknown>>("usage", "council_interaction", day(), home);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      delegationId: "brisk-amber-fox",
      parentSessionId: "parent-1",
      eventType: "council",
      eventSubtype: "debate_complete",
      durationMs: 12,
      data: { topic: "t", roundCount: 2 },
    });
    expect(readdirSync(join(home, "logs")).length).toBeGreaterThan(0);
  });

  it("session-scoped: writes the DB row exactly as before, no JSONL duplicate", () => {
    logCouncilInteraction("sess-1", "error", { eventSubtype: "x", data: { a: 1 } }, { home });
    expect(logInteraction).toHaveBeenCalledWith("sess-1", "error", { eventSubtype: "x", data: { a: 1 } });
    expect(readReportEvents("usage", "council_interaction", day(), home)).toHaveLength(0);
  });

  it("logRunInteraction: real session keeps the DB row; a bare run id goes to the sink tagged with runId", async () => {
    const { logRunInteraction } = await import("../interaction-sink.js");
    logRunInteraction({ sessionId: "sess-9", runId: "run-9" }, "council", { eventSubtype: "a" }, { home });
    expect(logInteraction).toHaveBeenCalledWith("sess-9", "council", { eventSubtype: "a" });
    logInteraction.mockClear();
    logRunInteraction({ runId: "run-9" }, "council", { eventSubtype: "b", data: { k: 1 } }, { home });
    expect(logInteraction).not.toHaveBeenCalled();
    const rows = readReportEvents<Record<string, unknown>>("usage", "council_interaction", day(), home);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: "run-9", eventSubtype: "b", data: { k: 1 } });
  });

  it("no council production file still logs under a fabricated 'unknown' session id", () => {
    const files = [
      ...runCouncilSourceFiles(),
      "llm.ts",
      ...DEBATE_SOURCE_FILES,
      "plan-execution.ts",
      "plan-phase.ts",
    ].map(
      (f) => [f, readSrc(join(__dirname, "..", f), "utf8")] as const,
    );
    for (const [f, text] of files) {
      expect(text, `${f} still passes "unknown" as a session id`).not.toMatch(
        /logInteraction\(\s*[\w.]+\s*\?\?\s*"unknown"/,
      );
    }
  });
});
