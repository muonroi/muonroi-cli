/**
 * Council crash breadcrumbs — the durable trail added after the 2026-09-09
 * `/ideal` crash left a 7m11s hole in `~/.muonroi-cli/debug.log` and no exit
 * record of any kind.
 *
 * What these pin:
 *   - a breadcrumb is a single JSONL line carrying ISO ts, ms-since-start,
 *     marker, pid and `process.memoryUsage()` (the memory series is the ONLY
 *     way this process can confirm or exclude an OOM after the fact);
 *   - the writer FAILS OPEN — a breadcrumb that cannot be written must never
 *     throw into the council path, and must still be reported (No Silent Catch);
 *   - the shared log rolls over at its configured byte limit;
 *   - the heartbeat only runs while a call is in flight, and stops on cleanup.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../utils/logger.js", async () => {
  const actual = await vi.importActual<typeof import("../../utils/logger.js")>("../../utils/logger.js");
  return {
    ...actual,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  };
});

import { bestEffortRemoveSync } from "../../__test-stubs__/cleanup";
import { withLogContext } from "../../utils/log-context.js";
import { diagnosticPath, logger } from "../../utils/logger.js";
import {
  __resetBreadcrumbStateForTests,
  type BreadcrumbRecord,
  beginCouncilCall,
  breadcrumb,
  breadcrumbFilePath,
  getLastBreadcrumb,
  getLastOpenPhase,
  isBreadcrumbEnabled,
  isHeartbeatArmed,
  MAX_OPEN_PHASES_PER_SESSION,
  MAX_TRACKED_SESSIONS,
  setBreadcrumbSession,
} from "../crash-breadcrumb.js";

const mockLoggerError = logger.error as unknown as ReturnType<typeof vi.fn>;

let tmpDir: string;
let filePath: string;

function readLines(p = filePath): BreadcrumbRecord[] {
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l))
    .filter((row) => row.namespace === "breadcrumb")
    .map((row) => row.context as BreadcrumbRecord);
}

beforeEach(() => {
  mockLoggerError.mockReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-breadcrumb-"));
  vi.stubEnv("MUONROI_CLI_HOME", tmpDir);
  vi.stubEnv("MUONROI_COUNCIL_BREADCRUMBS", "1");
  filePath = diagnosticPath();
  __resetBreadcrumbStateForTests();
});

afterEach(() => {
  __resetBreadcrumbStateForTests();
  vi.unstubAllEnvs();
  delete process.env.MUONROI_COUNCIL_BREADCRUMB_HEARTBEAT_MS;
  bestEffortRemoveSync(tmpDir, "src/council/__tests__/crash-breadcrumb.test.ts");
});

describe("breadcrumb()", () => {
  it("writes one JSONL line carrying timestamp, marker, pid and the memory sample", () => {
    breadcrumb("council.phase.enter", { phase: "synthesis", attempt: 1 });

    const lines = readLines();
    expect(lines).toHaveLength(1);
    const rec = lines[0];
    expect(rec.marker).toBe("council.phase.enter");
    expect(rec.pid).toBe(process.pid);
    expect(new Date(rec.ts).toString()).not.toBe("Invalid Date");
    expect(typeof rec.tMs).toBe("number");
    expect(rec.tMs).toBeGreaterThanOrEqual(0);
    // G4: without the memory series an OOM abort is unfalsifiable from disk.
    expect(rec.mem.rss).toBeGreaterThan(0);
    expect(typeof rec.mem.heapUsed).toBe("number");
    expect(typeof rec.mem.heapTotal).toBe("number");
    expect(typeof rec.mem.external).toBe("number");
    // caller-supplied fields survive verbatim
    expect(rec.phase).toBe("synthesis");
    expect(rec.attempt).toBe(1);
  });

  // A bare JSON.stringify loses the message and stack of an Error.
  it("serializes an Error placed in extra instead of collapsing it to '{}'", () => {
    breadcrumb("council.candidate.failed", { error: new Error("candidate boom") });
    const rec = readLines()[0] as unknown as { error: { message: string; stack?: string[] } };
    expect(rec.error.message).toBe("candidate boom");
    expect(Array.isArray(rec.error.stack)).toBe(true);
  });

  // The shared logger must also scrub Error properties on nested breadcrumb fields.
  describe("secret redaction", () => {
    it("redacts an sk- key, a bearer token, and an Authorization header embedded in message/stack", () => {
      const fakeKey = `sk-proj${"ABCDEF1234567890abcdef1234567890"}`;
      const fakeToken = `eyJhbGciOiJIUzI1NiJ9${".fakepayload.fakesignature1234567890"}`;
      const err = new Error(`auth failed with key ${fakeKey} — Authorization: Bearer ${fakeToken}`);
      err.stack = `Error: auth failed with key ${fakeKey}\n    at doAuth (Authorization: Bearer ${fakeToken})`;

      breadcrumb("council.candidate.failed", { error: err });

      const raw = fs.readFileSync(filePath, "utf8");
      expect(raw).not.toContain(fakeKey);
      expect(raw).not.toContain(fakeToken);
      const rec = readLines()[0] as unknown as { error: { message: string; stack: string[] } };
      expect(rec.error.message).toContain("[REDACTED");
      expect(rec.error.stack.join("\n")).toContain("[REDACTED");
    });

    it("redacts an Error subclass's token/apiKey/password own properties", () => {
      class SdkError extends Error {
        apiKey: string;
        constructor(message: string, apiKey: string) {
          super(message);
          this.name = "SdkError";
          this.apiKey = apiKey;
        }
      }
      const fakeKey = `sk-proj${"ABCDEF1234567890abcdef1234567890"}`;
      const err = new SdkError("sdk call failed", fakeKey);

      breadcrumb("council.candidate.failed", { error: err });

      const raw = fs.readFileSync(filePath, "utf8");
      expect(raw).not.toContain(fakeKey);
      const rec = readLines()[0] as unknown as { error: { apiKey: string } };
      expect(rec.error.apiKey).toBe("[REDACTED]");
    });
  });

  it("stamps the session id once set", () => {
    setBreadcrumbSession("sess-abc123");
    breadcrumb("council.candidate.start");
    expect(readLines()[0].sessionId).toBe("sess-abc123");
  });

  it("prefers the active turn over a previous council session and respects explicit attribution", () => {
    setBreadcrumbSession("previous");
    withLogContext({ sessionId: "active" }, () => {
      breadcrumb("phase.start");
      breadcrumb("child.start", { sessionId: "child" });
    });
    expect(readLines().map((record) => record.sessionId)).toEqual(["active", "child"]);
  });

  it("appends rather than truncating, so the trail survives across calls", () => {
    breadcrumb("a");
    breadcrumb("b");
    breadcrumb("c");
    expect(readLines().map((r) => r.marker)).toEqual(["a", "b", "c"]);
  });

  it("exposes the most recent record for the process-exit handler", () => {
    breadcrumb("council.phase.enter", { phase: "clarify" });
    const last = getLastBreadcrumb();
    expect(last?.marker).toBe("council.phase.enter");
    expect(last?.phase).toBe("clarify");
  });

  it("is a no-op when the kill switch is set", () => {
    process.env.MUONROI_COUNCIL_BREADCRUMBS = "0";
    expect(isBreadcrumbEnabled()).toBe(false);
    breadcrumb("suppressed");
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("is armed by DEFAULT — the whole point is that it is on when the crash recurs", () => {
    vi.stubEnv("VITEST", undefined);
    delete process.env.MUONROI_COUNCIL_BREADCRUMBS;
    expect(isBreadcrumbEnabled()).toBe(true);
  });
});

/**
 * Per-session tails and open-phase tracking, and the BOUND on both. This module
 * is loaded in every run and a long-lived process forks a fresh sub-session id
 * per reactive turn, so an unbounded per-session map is a leak.
 */
describe("per-session tails are bounded", () => {
  it("keeps each session's own tail while the process-global tail follows the last writer", () => {
    setBreadcrumbSession("sess-A");
    breadcrumb("pre-stream.routerDecide.start");
    setBreadcrumbSession("sess-B");
    breadcrumb("pre-stream.pilPrep.start");
    breadcrumb("pre-stream.pilPrep.end");

    expect(getLastBreadcrumb()?.marker).toBe("pre-stream.pilPrep.end");
    expect(getLastBreadcrumb("sess-A")?.marker).toBe("pre-stream.routerDecide.start");
    expect(getLastOpenPhase("sess-A")).toBe("routerDecide");
    expect(getLastOpenPhase("sess-B")).toBeNull();
  });

  it("evicts the LEAST-RECENTLY-written session once the cap is exceeded", () => {
    setBreadcrumbSession("victim");
    breadcrumb("pre-stream.flowGate.start");
    expect(getLastOpenPhase("victim")).toBe("flowGate");

    // Flood with exactly MAX_TRACKED_SESSIONS fresh sessions: `victim` is then
    // the oldest of MAX+1 and is the one dropped.
    for (let i = 0; i < MAX_TRACKED_SESSIONS; i++) {
      setBreadcrumbSession(`flood-${i}`);
      breadcrumb("pre-stream.pilPrep.start");
    }

    expect(getLastBreadcrumb("victim")).toBeNull();
    expect(getLastOpenPhase("victim")).toBeNull();
    // The newest entries survive intact.
    expect(getLastOpenPhase(`flood-${MAX_TRACKED_SESSIONS - 1}`)).toBe("pilPrep");
  });

  it("evicting an old session never corrupts a live one's answer", () => {
    setBreadcrumbSession("live");
    breadcrumb("pre-stream.subSessionSpawn.start");

    // Every flood session both opens AND closes a phase, so nothing but
    // bookkeeping pressure reaches the live session.
    for (let i = 0; i < MAX_TRACKED_SESSIONS * 3; i++) {
      setBreadcrumbSession(`churn-${i}`);
      breadcrumb("pre-stream.toolEngine.start");
      breadcrumb("pre-stream.toolEngine.end");
      // Keep `live` warm the way a real parent does — it is still writing.
      setBreadcrumbSession("live");
      breadcrumb("council.heartbeat", { inFlightCount: 1 });
    }

    expect(getLastBreadcrumb("live")?.marker).toBe("council.heartbeat");
    // The heartbeat is not a `.start`/`.end` pair, so it must not disturb the
    // open phase the watchdog needs.
    expect(getLastOpenPhase("live")).toBe("subSessionSpawn");
  });

  it("bounds the open-phase set per session, keeping the most recent starts", () => {
    setBreadcrumbSession("many-open");
    for (let i = 0; i < MAX_OPEN_PHASES_PER_SESSION + 5; i++) {
      breadcrumb(`pre-stream.phase${i}.start`);
    }
    // The newest start is the attribution; the oldest were dropped.
    expect(getLastOpenPhase("many-open")).toBe(`phase${MAX_OPEN_PHASES_PER_SESSION + 4}`);
    breadcrumb(`pre-stream.phase${MAX_OPEN_PHASES_PER_SESSION + 4}.end`);
    expect(getLastOpenPhase("many-open")).toBe(`phase${MAX_OPEN_PHASES_PER_SESSION + 3}`);
  });
});

describe("open-phase tracking matches the markers real call sites emit", () => {
  it("closes `council.candidate.start` on `.ok` and on `.failed`, not only on `.end`", () => {
    // council/llm.ts:1829 opens with `.start` and closes with `.ok` (:1849) or
    // `.failed` (:1772 via noteFailure) — a tracker that only honours `.end`
    // would leave every candidate permanently "open" and mis-attribute later.
    setBreadcrumbSession("cand");
    breadcrumb("council.candidate.start", { attempt: 1 });
    expect(getLastOpenPhase("cand")).toBe("council.candidate");
    breadcrumb("council.candidate.failed", { attempt: 1 });
    expect(getLastOpenPhase("cand")).toBeNull();

    breadcrumb("council.candidate.start", { attempt: 2 });
    breadcrumb("council.candidate.ok", { attempt: 2 });
    expect(getLastOpenPhase("cand")).toBeNull();
  });

  it("ignores a closer with no matching open start (the `blocked` candidate path)", () => {
    // llm.ts:1808-1822 calls noteFailure and `continue`s BEFORE any `.start`,
    // so a `.failed` with nothing open is a real trail shape. It must not
    // underflow into a negative depth that swallows the next real `.start`.
    setBreadcrumbSession("blocked");
    breadcrumb("council.candidate.failed", { reason: "blocked" });
    expect(getLastOpenPhase("blocked")).toBeNull();
    breadcrumb("council.candidate.start", { attempt: 2 });
    expect(getLastOpenPhase("blocked")).toBe("council.candidate");
  });

  it("keeps a concurrently re-entered phase open until every instance closes", () => {
    // A debate round runs several candidate chains in parallel under one
    // session, so the same stem is opened more than once before any closes.
    setBreadcrumbSession("parallel");
    breadcrumb("council.candidate.start", { attempt: 1 });
    breadcrumb("council.candidate.start", { attempt: 2 });
    breadcrumb("council.candidate.ok", { attempt: 1 });
    expect(getLastOpenPhase("parallel")).toBe("council.candidate");
    breadcrumb("council.candidate.failed", { attempt: 2 });
    expect(getLastOpenPhase("parallel")).toBeNull();
  });

  it("does not treat a marker with no verb segment as a phase", () => {
    setBreadcrumbSession("plain");
    breadcrumb("idle");
    expect(getLastOpenPhase("plain")).toBeNull();
    expect(getLastBreadcrumb("plain")?.marker).toBe("idle");
  });
});

describe("fail-open", () => {
  it("does not throw when the file cannot be written, and reports why", () => {
    // Point the writer at a path whose PARENT is a regular file: mkdirSync and
    // appendFileSync both fail with ENOTDIR/EEXIST.
    const blocker = path.join(tmpDir, "blocker");
    fs.writeFileSync(blocker, "not a directory");
    vi.stubEnv("MUONROI_CLI_HOME", blocker);
    __resetBreadcrumbStateForTests();

    expect(() => breadcrumb("should-not-throw")).not.toThrow();

    // No Silent Catch: module + operation + message.
    expect(mockLoggerError).toHaveBeenCalled();
    const [ns, msg, ctx] = mockLoggerError.mock.calls[0];
    expect(ns).toBe("orchestrator");
    expect(String(msg)).toContain("[crash-breadcrumb]");
    expect(String((ctx as { message?: string })?.message ?? "")).not.toBe("");
  });

  it("self-disables after repeated write failures instead of thrashing", () => {
    const blocker = path.join(tmpDir, "blocker2");
    fs.writeFileSync(blocker, "not a directory");
    vi.stubEnv("MUONROI_CLI_HOME", blocker);
    __resetBreadcrumbStateForTests();

    for (let i = 0; i < 5; i++) breadcrumb(`attempt-${i}`);

    expect(isBreadcrumbEnabled()).toBe(false);
    const disableMsg = mockLoggerError.mock.calls.map((c) => String(c[1])).find((m) => m.includes("disabled"));
    expect(disableMsg).toBeDefined();
  });
});

describe("bounding", () => {
  it("rolls over to .1 once the first active file exceeds the cap", () => {
    // Seed the active file just under the cap so one more line trips rotation.
    const maxBytes = 25 * 1024 * 1024;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "");
    fs.truncateSync(filePath, maxBytes);
    __resetBreadcrumbStateForTests();

    breadcrumb("after-rotation");

    const rotated = `${filePath}.1`;
    expect(fs.existsSync(rotated)).toBe(true);
    expect(fs.statSync(rotated).size).toBe(maxBytes);
    // The active file restarts with just the new line.
    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].marker).toBe("after-rotation");
  });
});

describe("heartbeat", () => {
  it("does not arm when no council call is in flight", () => {
    breadcrumb("idle");
    expect(isHeartbeatArmed()).toBe(false);
  });

  it("emits periodic samples while a call is in flight and stops on cleanup", async () => {
    process.env.MUONROI_COUNCIL_BREADCRUMB_HEARTBEAT_MS = "250";
    const stop = beginCouncilCall("council.synthesis", { modelId: "fixture-model-a" });
    expect(isHeartbeatArmed()).toBe(true);

    await new Promise((r) => setTimeout(r, 620));
    stop();
    expect(isHeartbeatArmed()).toBe(false);

    const beats = readLines().filter((r) => r.marker === "council.heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(2);
    const inFlight = beats[0].inFlight as Array<{ marker: string; elapsedMs: number; modelId?: string }>;
    expect(beats[0].inFlightCount).toBe(1);
    expect(inFlight[0].marker).toBe("council.synthesis");
    expect(inFlight[0].modelId).toBe("fixture-model-a");
    expect(inFlight[0].elapsedMs).toBeGreaterThan(0);
    // G4 again: every beat carries memory, so a rising series is visible even
    // when nothing else gets logged.
    expect(beats[0].mem.rss).toBeGreaterThan(0);

    const countAfterStop = readLines().length;
    await new Promise((r) => setTimeout(r, 400));
    expect(readLines().length).toBe(countAfterStop);
  });

  it("collapses concurrent in-flight calls into one line per tick", async () => {
    process.env.MUONROI_COUNCIL_BREADCRUMB_HEARTBEAT_MS = "250";
    const stopA = beginCouncilCall("council.opening", { modelId: "fixture-model-a" });
    const stopB = beginCouncilCall("council.opening", { modelId: "fixture-model-b" });

    await new Promise((r) => setTimeout(r, 350));
    stopA();
    stopB();

    const beats = readLines().filter((r) => r.marker === "council.heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(1);
    expect(beats[0].inFlightCount).toBe(2);
    expect((beats[0].inFlight as unknown[]).length).toBe(2);
  });

  it("returns an inert stop thunk when disabled, so callers need no branch", () => {
    process.env.MUONROI_COUNCIL_BREADCRUMBS = "0";
    const stop = beginCouncilCall("council.clarify");
    expect(isHeartbeatArmed()).toBe(false);
    expect(() => stop()).not.toThrow();
  });
});

describe("breadcrumbFilePath()", () => {
  it("writes only to the shared log even with a legacy path", () => {
    const legacy = path.join(tmpDir, "council-breadcrumbs.jsonl");
    vi.stubEnv("MUONROI_COUNCIL_BREADCRUMB_FILE", legacy);
    setBreadcrumbSession("session-1");
    breadcrumb("council.heartbeat", { inFlightCount: 2 });
    const entry = JSON.parse(fs.readFileSync(diagnosticPath(), "utf8"));
    expect(entry).toMatchObject({
      namespace: "breadcrumb",
      sessionId: "session-1",
      context: { marker: "council.heartbeat", inFlightCount: 2 },
    });
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it("defaults under the muonroi home, honouring MUONROI_CLI_HOME", () => {
    // The resolver follows the repo-wide `MUONROI_CLI_HOME ?? homedir() +
    // "/.muonroi-cli"` convention. This test used to assert the raw
    // `os.homedir()` form with no mock, so it named the operator's REAL crash
    // trail. Assert the convention instead, both branches.
    const saved = process.env.MUONROI_CLI_HOME;
    const pinned = path.join(os.tmpdir(), "breadcrumb-home-probe");
    process.env.MUONROI_CLI_HOME = pinned;
    try {
      expect(breadcrumbFilePath()).toBe(diagnosticPath(pinned));
      delete process.env.MUONROI_CLI_HOME;
      expect(breadcrumbFilePath()).toBe(diagnosticPath(path.join(os.homedir(), ".muonroi-cli")));
    } finally {
      if (saved === undefined) delete process.env.MUONROI_CLI_HOME;
      else process.env.MUONROI_CLI_HOME = saved;
    }
  });
});
