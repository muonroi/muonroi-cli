/**
 * Golden (characterization) record of the transcript store, recorded on the UNSPLIT
 * src/storage/transcript.ts before the transcript-store split
 * (docs/superpowers/plans/2026-12-20-transcript-store-split.md). Never edit it afterwards.
 *
 * Every public export of `../transcript.js` runs against a real temp SQLite DB with a pinned
 * clock. Each step records its return value (or the error it threw) and the ordered log trace
 * it produced (logger.debug/info/warn/error + console.error); each scenario ends with the rows
 * of every table the store writes. Session ids, random tool_call ids and oversized strings are
 * scrubbed so the record is environment-independent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import { closeDatabase, getDatabase } from "../db.js";
import { SessionStore } from "../sessions.js";
import * as T from "../transcript.js";

const PINNED_CLI_HOME = process.env.MUONROI_CLI_HOME;
const MODEL = "golden-model";

let tmpHome: string;
let prevHome: string | undefined;
let prevUserProfile: string | undefined;
let store: SessionStore;
let trace: unknown[] = [];
let labels: Array<[string, string]> = [];
let record: unknown[] = [];

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-tgolden-"));
  prevHome = process.env.HOME;
  prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.MUONROI_CLI_HOME = path.join(tmpHome, ".muonroi-cli");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
  closeDatabase();
  getDatabase();
  store = new SessionStore(tmpHome);
  labels = [];
  record = [];
  trace = [];
  for (const level of ["debug", "info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(((ns: string, msg: string, ctx?: unknown) => {
      trace.push([level, ns, msg, ctx]);
    }) as never);
  }
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    trace.push(["console.error", ...args]);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  closeDatabase();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (PINNED_CLI_HOME === undefined) delete process.env.MUONROI_CLI_HOME;
  else process.env.MUONROI_CLI_HOME = PINNED_CLI_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function tick(ms = 1000): void {
  vi.setSystemTime(new Date(Date.now() + ms));
}

function session(label: string, parent?: { id: string; kind: "rotation" | "subagent" }, advance = true): string {
  const info = store.createSession(MODEL, "agent" as never, tmpHome);
  if (parent) store.linkChild(info.id, parent.id, parent.kind);
  labels.push([info.id, `<${label}>`]);
  if (advance) tick();
  return info.id;
}

function scrub<V>(value: V): V {
  let json = JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) return { error: v.message };
    if (v instanceof Map) return { map: [...v.entries()] };
    if (typeof v === "string" && v.length > 400) return `${v.slice(0, 80)}…[len=${v.length}]`;
    return v;
  });
  if (json === undefined) return value;
  for (const [id, label] of labels) json = json.split(id).join(label);
  json = json.replace(/approved-plan-\d+-[a-z0-9]+/g, "approved-plan-<id>");
  json = json.replace(/ideal-run-\d+-[a-z0-9]+/g, "ideal-run-<id>");
  return JSON.parse(json) as V;
}

/** Run one store call; record its result (or the error it threw) and the logs it emitted. */
function act<R>(label: string, fn: () => R): R | undefined {
  trace = [];
  let result: R | undefined;
  let entry: Record<string, unknown>;
  try {
    result = fn();
    entry = { step: label, result: result === undefined ? "<undefined>" : result };
  } catch (err) {
    entry = { step: label, threw: (err as Error).message };
  }
  entry.logs = trace;
  record.push(scrub(entry));
  trace = [];
  return result;
}

function dumpRows(): unknown {
  const db = getDatabase();
  const q = (sql: string) => {
    try {
      return db.prepare(sql).all();
    } catch (err) {
      return { unavailable: (err as Error).message };
    }
  };
  return scrub({
    sessions: q("SELECT id, parent_session_id, status, created_at, updated_at FROM sessions ORDER BY rowid"),
    messages: q("SELECT session_id, seq, role, status, created_at, message_json FROM messages ORDER BY rowid"),
    tool_calls: q("SELECT * FROM tool_calls ORDER BY id"),
    tool_results: q("SELECT * FROM tool_results ORDER BY id"),
    compactions: q("SELECT * FROM compactions ORDER BY id"),
    fts: q("SELECT * FROM session_history_fts ORDER BY rowid"),
  });
}

function rawInsert(sessionId: string, seq: number, role: string, json: string): void {
  getDatabase()
    .prepare(
      "INSERT INTO messages (session_id, seq, role, message_json, created_at, status) VALUES (?, ?, ?, ?, ?, 'completed')",
    )
    .run(sessionId, seq, role, json, new Date().toISOString());
}

const user = (content: string) => ({ role: "user", content }) as never;
const sys = (content: string) => ({ role: "system", content }) as never;
const text = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] }) as never;
const calls = (t: string, ...cs: Array<[string, string, unknown]>) =>
  ({
    role: "assistant",
    content: [
      ...(t ? [{ type: "text", text: t }] : []),
      ...cs.map(([toolCallId, toolName, input]) => ({ type: "tool-call", toolCallId, toolName, input })),
    ],
  }) as never;
const results = (...rs: Array<[string, string, unknown]>) =>
  ({
    role: "tool",
    content: rs.map(([toolCallId, toolName, output]) => ({ type: "tool-result", toolCallId, toolName, output })),
  }) as never;

describe("transcript store golden (recorded on the unsplit transcript.ts)", () => {
  it("message persistence + write-ahead lifecycle", () => {
    const s = session("S");
    act("getNextMessageSequence empty", () => T.getNextMessageSequence(s));
    act("persistMessageWriteAhead seq1", () =>
      T.persistMessageWriteAhead(s, 1, "user", JSON.stringify({ role: "user", content: "read a.ts" })),
    );
    act("persistMessageWriteAhead seq1 again (taken)", () =>
      T.persistMessageWriteAhead(s, 1, "user", JSON.stringify({ role: "user", content: "dup" })),
    );
    tick();
    act("persistToolCallWriteAhead call-1", () =>
      T.persistToolCallWriteAhead(s, 2, "call-1", "read_file", '{"path":"a.ts"}'),
    );
    act("persistToolResultWriteAhead call-1", () =>
      T.persistToolResultWriteAhead(s, "call-1", { success: true, output: "write-ahead body" }),
    );
    act("persistToolResultWriteAhead no row", () =>
      T.persistToolResultWriteAhead(s, "call-missing", { success: false, error: "boom" }),
    );
    act("persistToolCallWriteAhead call-2", () => T.persistToolCallWriteAhead(s, 2, "call-2", "bash", '{"cmd":"x"}'));
    act("markToolCallErrored call-2", () =>
      T.markToolCallErrored(s, "call-2", "auth failed: Authorization header rejected"),
    );
    act("persistToolCallWriteAhead call-3", () =>
      T.persistToolCallWriteAhead(s, 2, "call-3", "grep", '{"pattern":"real args"}'),
    );
    act("persistToolResultWriteAhead call-3", () =>
      T.persistToolResultWriteAhead(s, "call-3", { success: true, output: "grep hits (first)" }),
    );
    act("persistToolResultWriteAhead call-3 again (replaces)", () =>
      T.persistToolResultWriteAhead(s, "call-3", { success: true, output: "grep hits" }),
    );
    act("markToolCallErrored unknown call", () => T.markToolCallErrored(s, "call-nope", "x"));
    act("markMessageCompleted seq1", () => T.markMessageCompleted(s, 1));
    tick();
    act("appendMessages turn", () =>
      T.appendMessages(s, [
        calls(
          "looking",
          ["call-1", "read_file", { path: "a.ts" }],
          ["call-2", "bash", { cmd: "x" }],
          ["call-3", "grep", { __elided_note: "[earlier call args elided by compactor]" }],
        ),
        results(
          ["call-1", "read_file", { type: "json", value: { success: true, output: "final body" } }],
          ["call-3", "grep", { type: "text", value: "[elided by sub-agent compactor]" }],
          ["call-4", "glob", { type: "text", value: "a.ts\nb.ts" }],
        ),
        text("done"),
      ]),
    );
    act("appendMessages empty", () => T.appendMessages(s, []));
    act("appendSystemMessage", () => T.appendSystemMessage(s, "[note] system row"));
    act("getNextMessageSequence after turn", () => T.getNextMessageSequence(s));
    act("persistMessageWriteAhead unparseable json (FTS parse failure)", () =>
      T.persistMessageWriteAhead(s, 7, "user", "{not json"),
    );
    act("markMessageErrored seq7", () => T.markMessageErrored(s, 7));
    act("markMessageErrored completed row (no-op)", () => T.markMessageErrored(s, 1));
    act("persistMessageWriteAhead seq8", () => T.persistMessageWriteAhead(s, 8, "user", JSON.stringify(user("q8"))));
    act("persistMessageWriteAhead seq9", () => T.persistMessageWriteAhead(s, 9, "user", JSON.stringify(user("q9"))));
    act("markLatestPendingMessageErrored", () => T.markLatestPendingMessageErrored(s));
    act("markLatestPendingMessageErrored again", () => T.markLatestPendingMessageErrored(s));
    act("markLatestPendingMessageErrored again 2", () => T.markLatestPendingMessageErrored(s));
    act("markLatestPendingMessageErrored none", () => T.markLatestPendingMessageErrored(s));
    act("persistMessageWriteAhead seq10 (stale)", () =>
      T.persistMessageWriteAhead(s, 10, "user", JSON.stringify(user("q10"))),
    );
    act("persistToolCallWriteAhead call-5 (stale)", () => T.persistToolCallWriteAhead(s, 10, "call-5", "bash", "{}"));
    tick(10 * 60 * 1000);
    act("persistMessageWriteAhead seq11 (fresh)", () =>
      T.persistMessageWriteAhead(s, 11, "user", JSON.stringify(user("q11"))),
    );
    act("persistToolCallWriteAhead call-6 (fresh)", () => T.persistToolCallWriteAhead(s, 11, "call-6", "bash", "{}"));
    act("sweepStalePendingRows default", () => T.sweepStalePendingRows());
    act("sweepStalePendingRows 0ms", () => T.sweepStalePendingRows(0));
    record.push({ rows: dumpRows() });
    expect(record).toMatchSnapshot();
  });

  it("compaction records + model-facing loaders", () => {
    const s = session("S");
    act("appendMessages history", () =>
      T.appendMessages(s, [
        user("first request"),
        calls("", ["c1", "read_file", { path: "x" }]),
        results(["c1", "read_file", { type: "text", value: "x body" }]),
        text("answer one"),
        user("second request"),
        calls("checking", ["c2", "bash", { cmd: "ls" }], ["c-img", "screenshot", {}]),
      ]),
    );
    tick();
    rawInsert(s, 7, "tool", "{bad json");
    rawInsert(
      s,
      8,
      "tool",
      JSON.stringify(results(["c-orphan", "bash", { type: "text", value: "orphan" }], ["c2", "bash", "ls out"])),
    );
    rawInsert(
      s,
      9,
      "tool",
      JSON.stringify(
        results([
          "c-img",
          "screenshot",
          { type: "text", value: `data:image/png;base64,${"A".repeat(60_000)}`, raw: "B".repeat(3000) },
        ]),
      ),
    );
    rawInsert(s, 10, "tool", JSON.stringify(results(["c-only-orphan", "bash", "x"])));
    act("appendMessages tail", () => T.appendMessages(s, [text("answer two"), user("third request")]));
    act("loadLatestCompaction none", () => T.loadLatestCompaction(s));
    act("loadRawTranscript", () => T.loadRawTranscript(s));
    act("loadTranscriptState no compaction", () => T.loadTranscriptState(s));
    tick();
    act("appendCompaction with retained context", () =>
      T.appendCompaction(s, 5, "  summary of first request  ", 4321, "[retained] working set"),
    );
    act("appendCompaction without retained context", () => T.appendCompaction(s, 5, "summary v2", 5000));
    act("loadLatestCompaction", () => T.loadLatestCompaction(s));
    act("loadTranscriptState compacted", () => T.loadTranscriptState(s));
    act("loadTranscript compacted", () => T.loadTranscript(s));
    act("setLatestCompactionShrink", () =>
      T.setLatestCompactionShrink(s, {
        v: 1,
        throughSeq: 12,
        level: 1,
        tailFromSeq: 11,
        currentTurnFromSeq: 12,
        droppedRanges: [[6, 6]],
      }),
    );
    act("loadLatestCompaction with shrink", () => T.loadLatestCompaction(s));
    act("loadTranscriptState shrunk", () => T.loadTranscriptState(s));
    getDatabase().prepare("UPDATE compactions SET shrink_json = ? WHERE session_id = ?").run('{"v":2}', s);
    act("loadLatestCompaction malformed shrink", () => T.loadLatestCompaction(s));
    getDatabase().prepare("UPDATE compactions SET shrink_json = ? WHERE session_id = ?").run("{oops", s);
    act("loadLatestCompaction unparseable shrink", () => T.loadLatestCompaction(s));
    record.push({ rowsBeforeRevert: dumpRows() });
    tick();
    act("revertLatestCompaction", () => T.revertLatestCompaction(s));
    act("loadLatestCompaction after revert", () => T.loadLatestCompaction(s));
    act("revertLatestCompaction again", () => T.revertLatestCompaction(s));
    act("revertLatestCompaction nothing left", () => T.revertLatestCompaction(s));
    act("loadLatestCompaction after full revert", () => T.loadLatestCompaction(s));
    record.push({ rows: dumpRows() });
    expect(record).toMatchSnapshot();
  });

  it("session chain, chain infos and chain transcript", () => {
    const lone = session("lone");
    act("getSessionChain lone", () => T.getSessionChain(lone));
    act("getSessionChainInfos lone", () => T.getSessionChainInfos(lone));
    act("getSessionChainInfos unknown", () => T.getSessionChainInfos("no-such-session"));
    act("getSessionChain unknown", () => T.getSessionChain("no-such-session"));
    T.appendMessages(lone, [user("lone q"), text("lone a")]);
    act("loadSessionChainTranscriptState lone", () => T.loadSessionChainTranscriptState(lone));

    // Root and its rotation share one created_at millisecond: the chain breaks the tie by rowid.
    const root = session("root", undefined, false);
    const rot = session("rotation", { id: root, kind: "rotation" });
    T.appendMessages(root, [user("root q1"), calls("", ["rc1", "bash", { cmd: "a" }])]);
    T.appendMessages(rot, [results(["rc1", "bash", "a out"]), user("rot q"), text("rot a")]);
    tick();
    const sub = session("subagent", { id: root, kind: "subagent" });
    T.appendMessages(sub, [user("sub q"), calls("", ["sc1", "grep", { p: 1 }])]);
    T.appendCompaction(sub, 2, "sub summary", 99);
    tick();
    const grand = session("grandchild", { id: sub, kind: "subagent" });
    T.appendMessages(grand, [user("grand q"), text("grand a")]);
    act("getSessionChain from grandchild", () => T.getSessionChain(grand));
    act("getSessionChain from root", () => T.getSessionChain(root));
    act("getSessionChainInfos from subagent", () => T.getSessionChainInfos(sub));
    act("loadSessionChainTranscriptState subagent", () => T.loadSessionChainTranscriptState(sub));
    act("loadSessionChainTranscriptState root", () => T.loadSessionChainTranscriptState(root));
    record.push({ rows: dumpRows() });
    expect(record).toMatchSnapshot();
  });

  it("buildChatEntries over a session chain", () => {
    const root = session("root");
    const summaryMsg = (s: string) => sys(`[Context checkpoint summary]\n${s}`);
    T.appendMessages(root, [
      user("  please fix the bug  "),
      {
        role: "user",
        content: [
          { type: "text", text: "see image" },
          { type: "image", image: "aGk=" },
          { type: "file", data: "aGk=", mediaType: "text/plain", filename: "a.txt" },
          { type: "file", data: "aGk=", mediaType: "text/plain" },
        ],
      } as never,
      { role: "user", content: "internal nudge", providerOptions: { muonroi: { internalActivity: true } } } as never,
      sys("[Council Round 1] raw json"),
      sys("[Debate Transcript] x"),
      sys("plain system note"),
      summaryMsg("root summary"),
      calls("reading files", ["t1", "read_file", { path: "a.ts" }], ["t2", "bash", { cmd: "ls" }]),
      results(
        ["t1", "read_file", { type: "json", value: { success: true, output: "file a" } }],
        ["t2", "bash", { type: "text", value: "ls out" }],
        ["t-unknown", "glob", { type: "text", value: "g" }],
      ),
      calls("", ["r1", "respond_plan", { steps: ["a"] }]),
      results(["r1", "respond_plan", { type: "json", value: { steps: ["a"] } }]),
      calls("", ["r2", "respond_general", { response: "errored answer" }]),
      calls("", ["r3", "respond_unknownkind", { x: 1 }]),
      results(["r3", "respond_unknownkind", { x: 1 }]),
    ]);
    tick();
    const absorbed = session("absorbed-child", { id: root, kind: "subagent" });
    T.appendMessages(absorbed, [
      summaryMsg("parent summary seen by child"),
      user("child task prompt"),
      text("child intermediate"),
      text("child final answer"),
    ]);
    tick();
    T.appendMessages(root, [text("child final answer")]);
    tick();
    const reviewed = session("reviewed-helper", { id: root, kind: "subagent" });
    T.appendMessages(reviewed, [
      user("helper prompt"),
      text("helper says"),
      calls("", ["hr", "respond_general", { response: "helper" }]),
      results(["hr", "respond_general", { type: "json", value: { response: "helper" } }]),
    ]);
    tick();
    T.appendMessages(root, [sys(`[Helper receipt: ${reviewed}] reviewed`), text("root final")]);
    T.persistToolResultWriteAhead(root, "t2", { success: false, error: "stored error wins" });
    // The parent echoes the child's prompt; the child's own copy is skipped, the parent's is re-timed.
    T.appendMessages(root, [user("child task prompt")]);
    act("buildChatEntries from root", () => T.buildChatEntries(root));
    act("buildChatEntries from reviewed helper (current session)", () => T.buildChatEntries(reviewed));
    const empty = session("empty");
    act("buildChatEntries empty session", () => T.buildChatEntries(empty));
    expect(record).toMatchSnapshot();
  });

  it("session plan state + /ideal run records", () => {
    const root = session("root");
    const child = session("child", { id: root, kind: "rotation" });
    const other = session("other");
    act("sessionUsedFlowWorkflow none", () => T.sessionUsedFlowWorkflow(child));
    act("getLastTodoWriteArgs none", () => T.getLastTodoWriteArgs(child));
    act("getLastApprovedPlan none", () => T.getLastApprovedPlan(child));
    act("getLastIdealRun none", () => T.getLastIdealRun(child));
    act("getLastIdealRun unknown session", () => T.getLastIdealRun("no-such-session"));
    T.appendMessages(root, [
      calls("", ["f1", "flowx_status", {}], ["td1", "todo_write", { todos: ["root"] }]),
      calls("", ["f2", "gsd_plan", {}]),
    ]);
    act("sessionUsedFlowWorkflow gsd_ in root", () => T.sessionUsedFlowWorkflow(child));
    T.appendMessages(child, [
      calls("", ["td2", "todo_write", { todos: ["child older"] }]),
      calls("", ["td3", "todo_write", { todos: ["child newest"] }]),
    ]);
    act("getLastTodoWriteArgs child wins", () => T.getLastTodoWriteArgs(root));
    T.appendMessages(other, [calls("", ["fx", "flow_next", {}])]);
    act("sessionUsedFlowWorkflow flow_", () => T.sessionUsedFlowWorkflow(other));
    act("persistApprovedPlan empty text", () => T.persistApprovedPlan(root, ""));
    act("persistApprovedPlan empty session", () => T.persistApprovedPlan("", "plan"));
    T.appendMessages(other, [calls("", ["p1", "respond_plan", { plan: { steps: ["s1", "s2"] } }])]);
    act("getLastApprovedPlan respond_plan fallback", () => T.getLastApprovedPlan(other));
    T.appendMessages(other, [calls("", ["p2", "generate_plan", "raw plan text"])]);
    act("getLastApprovedPlan generate_plan string", () => T.getLastApprovedPlan(other));
    getDatabase()
      .prepare(
        "INSERT INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at) VALUES (?, 0, 'p3', 'generate_plan', 'not json plan', 'completed', ?)",
      )
      .run(other, new Date().toISOString());
    act("getLastApprovedPlan non-json", () => T.getLastApprovedPlan(other));
    tick();
    act("persistApprovedPlan root", () => T.persistApprovedPlan(root, "1. do it\n2. ship"));
    act("getLastApprovedPlan synthetic from child", () => T.getLastApprovedPlan(child));
    const autopilot = {
      status: "running",
      armedAt: "2026-03-01T10:00:00.000Z",
      turns: 2,
      totalTurns: 5,
      noProgressStreak: 0,
      transientErrorStreak: 1,
      signals: { workspace: "w", delegationsStarted: 1, delegationsFinished: 1, flow: "plan" },
      spentUsd: 0.5,
      stop: { reason: "budget_turns", detail: "cap", at: "2026-03-01T11:00:00.000Z" },
    };
    act("persistIdealRun empty session", () => T.persistIdealRun("", null));
    tick();
    act("persistIdealRun full", () =>
      T.persistIdealRun(child, {
        goal: "ship it",
        startedAt: "2026-03-01T10:00:00.000Z",
        baseCommit: "abc123",
        autopilot: autopilot as never,
      }),
    );
    act("getLastIdealRun full from root", () => T.getLastIdealRun(root));
    tick();
    act("persistIdealRun bad autopilot", () =>
      T.persistIdealRun(root, {
        goal: "g2",
        startedAt: "2026-03-01T12:00:00.000Z",
        baseCommit: "",
        autopilot: { ...autopilot, stop: { reason: "bogus", detail: "x", at: "y" } } as never,
      }),
    );
    act("getLastIdealRun bad autopilot", () => T.getLastIdealRun(root));
    tick();
    act("persistIdealRun minimal", () => T.persistIdealRun(root, { goal: "g3", startedAt: "s" }));
    act("getLastIdealRun minimal", () => T.getLastIdealRun(child));
    tick();
    act("persistIdealRun close", () => T.persistIdealRun(root, null));
    act("getLastIdealRun closed", () => T.getLastIdealRun(root));
    getDatabase()
      .prepare(
        "INSERT INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at) VALUES (?, 0, 'ir-bad', '__ideal_run', '{broken', 'completed', ?)",
      )
      .run(root, new Date().toISOString());
    act("getLastIdealRun unparseable", () => T.getLastIdealRun(root));
    getDatabase()
      .prepare(
        "INSERT INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at) VALUES (?, 0, 'ir-nogoal', '__ideal_run', '{\"startedAt\":\"s\"}', 'completed', ?)",
      )
      .run(root, new Date().toISOString());
    act("getLastIdealRun missing goal", () => T.getLastIdealRun(root));
    act("AUTOPILOT_STOP_REASONS", () => T.AUTOPILOT_STOP_REASONS);
    record.push({ rows: dumpRows() });
    expect(record).toMatchSnapshot();
  });

  it("fail-open and failure paths when tables are missing", () => {
    const s = session("S");
    T.appendMessages(s, [user("q"), calls("", ["c1", "bash", {}])]);
    const db = getDatabase();
    db.exec("DROP TRIGGER IF EXISTS t_sessions_delete_fts");
    db.exec("DROP TABLE session_history_fts");
    act("appendMessages without FTS (throws, rolls back)", () => T.appendMessages(s, [text("lost")]));
    act("persistMessageWriteAhead without FTS", () =>
      T.persistMessageWriteAhead(s, 3, "user", JSON.stringify(user("x"))),
    );
    act("appendCompaction ok without FTS", () => T.appendCompaction(s, 1, "sum", 1));
    act("appendCompaction with retained context without FTS (throws)", () =>
      T.appendCompaction(s, 1, "sum2", 1, "retained"),
    );
    db.exec("DROP TABLE tool_results");
    act("persistToolResultWriteAhead without tool_results", () =>
      T.persistToolResultWriteAhead(s, "c1", { success: true, output: "o" }),
    );
    db.exec("DROP TABLE tool_calls");
    act("persistToolCallWriteAhead", () => T.persistToolCallWriteAhead(s, 2, "c2", "bash", "{}"));
    act("markToolCallErrored", () => T.markToolCallErrored(s, "c1", "err"));
    act("sessionUsedFlowWorkflow", () => T.sessionUsedFlowWorkflow(s));
    act("getLastTodoWriteArgs", () => T.getLastTodoWriteArgs(s));
    act("persistApprovedPlan", () => T.persistApprovedPlan(s, "plan"));
    act("getLastApprovedPlan", () => T.getLastApprovedPlan(s));
    act("persistIdealRun", () => T.persistIdealRun(s, null));
    act("getLastIdealRun", () => T.getLastIdealRun(s));
    act("sweepStalePendingRows", () => T.sweepStalePendingRows());
    act("buildChatEntries", () => T.buildChatEntries(s));
    db.exec("DROP TABLE compactions");
    act("loadTranscriptState without compactions", () => T.loadTranscriptState(s));
    act("revertLatestCompaction without compactions", () => T.revertLatestCompaction(s));
    act("setLatestCompactionShrink without compactions", () =>
      T.setLatestCompactionShrink(s, {
        v: 1,
        throughSeq: 1,
        level: 0,
        tailFromSeq: null,
        currentTurnFromSeq: 1,
        droppedRanges: [],
      }),
    );
    db.exec("DROP TABLE messages");
    act("persistMessageWriteAhead without messages", () => T.persistMessageWriteAhead(s, 9, "user", "{}"));
    act("markMessageCompleted", () => T.markMessageCompleted(s, 1));
    act("markMessageErrored", () => T.markMessageErrored(s, 1));
    act("markLatestPendingMessageErrored", () => T.markLatestPendingMessageErrored(s));
    act("getSessionChainInfos", () => T.getSessionChainInfos(s));
    act("getNextMessageSequence", () => T.getNextMessageSequence(s));
    act("loadRawTranscript", () => T.loadRawTranscript(s));
    db.exec("ALTER TABLE sessions RENAME TO sessions_gone");
    act("getSessionChain without sessions", () => T.getSessionChain(s));
    act("loadSessionChainTranscriptState without sessions", () => T.loadSessionChainTranscriptState(s));
    record.push({ rows: dumpRows() });
    expect(record).toMatchSnapshot();
  });
});
