import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticPath } from "../utils/logger.js";
import { mirrorFeedbackLocally, mirrorRecallLocally } from "./search.js";
import {
  appendTrajectoryEvent,
  disableTrajectoryLogging,
  getSessionsDir,
  setSessionsDir,
} from "./session-trajectory.js";
import { emitTranscriptToDisk } from "./transcript-emit.js";

const privateText = "private fixture";
const sessionId = "session-1";
const base = { ts: "2026-12-15T00:00:00.000Z", sessionId };
const initialDir = getSessionsDir();
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ee-projection-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_EXPERIENCE_ROOT_OVERRIDE", home);
  vi.stubEnv("MUONROI_DISABLE_TRANSCRIPT_EMIT", "0");
  setSessionsDir(join(home, "sessions"));
  writeFileSync(join(home, "config.json"), "{}");
});
afterEach(() => {
  setSessionsDir(initialDir);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("EE diagnostics", () => {
  it("projects only outcomes, leaving content in EE and existing interaction events unduplicated", async () => {
    const activity = join(home, "activity.jsonl");
    await mirrorRecallLocally(
      privateText,
      { sourceSession: sessionId, entries: [{ id: privateText, collection: privateText }] },
      activity,
    );
    await mirrorFeedbackLocally(privateText, privateText, "FOLLOWED", privateText, activity);
    await appendTrajectoryEvent({ ...base, kind: "user_turn", excerpt: privateText, vetoDetected: false });
    await appendTrajectoryEvent({
      ...base,
      kind: "intercept",
      toolName: privateText,
      decision: "allow",
      matchIds: [],
      matchCount: 0,
    });
    await appendTrajectoryEvent({
      ...base,
      kind: "warning_surfaced",
      toolName: privateText,
      principleIds: [privateText],
    });
    await appendTrajectoryEvent({
      ...base,
      kind: "posttool",
      toolName: privateText,
      success: false,
      durationMs: 11,
      verifyResult: privateText,
    });
    await appendTrajectoryEvent({ ...base, kind: "verify", result: "pass", detail: privateText });
    const transcript = emitTranscriptToDisk(
      [{ role: "user", content: privateText }],
      sessionId,
      "cli-clear",
      privateText,
    );
    expect(readFileSync(transcript!, "utf8")).toContain(privateText);
    expect(readFileSync(activity, "utf8")).toContain(privateText);
    expect(readFileSync(join(getSessionsDir(), sessionId + ".jsonl"), "utf8")).toContain(privateText);
    const text = readFileSync(diagnosticPath(), "utf8");
    expect(text).not.toContain(privateText);
    const rows = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.every((row) => row.namespace === "ee")).toBe(true);
    expect(rows).toMatchObject([
      { sessionId, message: "recall", context: { count: 1 } },
      { message: "feedback", context: { verdict: "FOLLOWED" } },
      { sessionId, message: "warning_surfaced", context: { count: 1 } },
      { sessionId, message: "posttool", level: "warn", context: { success: false, elapsedMs: 11 } },
      { sessionId, message: "verify", context: { result: "pass" } },
      { sessionId, message: "transcript", context: { reason: "cli-clear", count: 1 } },
    ]);
  });

  it("preserves opt-outs without emitting diagnostics", async () => {
    vi.stubEnv("MUONROI_DISABLE_TRANSCRIPT_EMIT", "1");
    disableTrajectoryLogging();
    await appendTrajectoryEvent({ ...base, kind: "verify", result: "fail" });
    expect(emitTranscriptToDisk([{ role: "user", content: privateText }], sessionId, "cli-exit")).toBeNull();
    expect(existsSync(diagnosticPath())).toBe(false);
  });
});
