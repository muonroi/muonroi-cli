import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBackgroundWakePrompt,
  buildRateLimitRule,
  formatBackgroundProcessStarted,
  formatDelegationStarted,
  getProgressWakeDebounceMs,
  isBackgroundAutoWakeEnabled,
  longestSleepSeconds,
  maxParallelBackgroundAgents,
  parallelLimitRefusal,
  parseBackgroundProcessStarted,
  parseDelegationStartedId,
  parseWakeNotices,
  providerCapacityNote,
  shouldWakeForNotices,
  UNDECLARED_MAX_PARALLEL_AGENTS,
} from "../background-jobs.js";

describe("started-line round trip", () => {
  it("recovers a delegation id from the line the tool returned", () => {
    expect(parseDelegationStartedId(`${formatDelegationStarted("calm-teal-owl")}\nAgent: explore`)).toBe(
      "calm-teal-owl",
    );
    expect(parseDelegationStartedId("Delegation finished")).toBeNull();
    expect(parseDelegationStartedId(undefined)).toBeNull();
  });

  it("recovers a background process id and pid", () => {
    expect(parseBackgroundProcessStarted(`${formatBackgroundProcessStarted(12, 3456)}\nCommand: x`)).toEqual({
      id: 12,
      pid: 3456,
    });
    expect(parseBackgroundProcessStarted("ok")).toBeNull();
  });
});

describe("longestSleepSeconds", () => {
  it.each([
    ["sleep 120; cat results.txt", 120],
    ["cd repo && sleep 30 && ls", 30],
    ["sleep 2m", 120],
    ["while true; do sleep 15; done", 15],
    ["Start-Sleep -Seconds 45", 45],
    ["Start-Sleep 25", 25],
    ["timeout /t 60", 60],
  ])("reads %s as %i s", (cmd, secs) => {
    expect(longestSleepSeconds(cmd)).toBe(secs);
  });

  it.each([
    "ls -la",
    "npm run sleep-test",
    "echo sleep 100",
    "Start-Sleep -Milliseconds 500",
    "grep sleep file",
  ])("ignores %s", (cmd) => {
    expect(longestSleepSeconds(cmd)).toBe(0);
  });
});

describe("auto-wake", () => {
  it("is on by default and opt-out with =0", () => {
    expect(isBackgroundAutoWakeEnabled({})).toBe(true);
    expect(isBackgroundAutoWakeEnabled({ MUONROI_BACKGROUND_AUTOWAKE: "0" })).toBe(false);
    expect(isBackgroundAutoWakeEnabled({ MUONROI_BACKGROUND_AUTOWAKE: "off" })).toBe(false);
  });

  it("puts unversioned notices into the wake prompt", () => {
    const p = buildBackgroundWakePrompt(["Background agent complete: `a`", "Background process finished: id 2"]);
    expect(p).toContain("Background agent complete: `a`");
    expect(p).toContain("Background process finished: id 2");
  });

  it("uses the persisted transcript for versioned completion notices", () => {
    const notice = `Background agent complete: \`demo\`\njobId=demo\nresultVersion=${"f".repeat(64)}\nTitle: completed task`;
    const wake = buildBackgroundWakePrompt([notice, "Background process finished: id 2"]);
    expect(wake).toContain("[background jobs finished]");
    expect(wake).toContain("Background process finished: id 2");
    expect(wake).not.toContain("jobId=demo");
  });
});

// Verbatim worker-message notice from the measured session (seq 94): a worker
// reporting a blocker as kind=progress. By default progress never wakes (S1a);
// with MUONROI_WAKE_ON_PROGRESS=1 it is debounced (the numeric-debounce tests below).
const SEQ94_NOTICE =
  "[Worker messages jobId=clever-blue-panda status=running]\n\n" +
  "[worker-message:9969b07b-64db-44e5-a764-08baf46e9074] messageId=9969b07b-64db-44e5-a764-08baf46e9074 sequence=1 sender=worker kind=progress\n" +
  "Reading W2 targets. No shell/git/EE tools granted, so cannot inspect current git diffs or EE recall; will preserve current content via targeted edits. Need parent baseline diff/verification support; only full recipe gates available here, no scoped test command.\n";

const progressNotice = (jobId: string, body = "working") =>
  `[Worker messages jobId=${jobId} status=running]\n\n[worker-message:m1] messageId=m1 sequence=2 sender=worker kind=progress\n${body}`;
const questionNotice = (jobId: string) =>
  `[Worker messages jobId=${jobId} status=running]\n\n[worker-message:m2] messageId=m2 sequence=3 sender=worker kind=question deadlineAt=2026-01-01T00:00:00.000Z\nMay I edit x?`;
const FAILED_NOTICE = `Background agent failed: \`x\`\njobId=x\nresultVersion=${"a".repeat(64)}`;

describe("progress wake debounce", () => {
  it("parses only header lines, ignoring kind= in bodies", () => {
    expect(parseWakeNotices([SEQ94_NOTICE])).toEqual({
      terminalOrOther: false,
      questionJobIds: [],
      progressJobIds: ["clever-blue-panda"],
    });
    expect(parseWakeNotices([questionNotice("q1"), FAILED_NOTICE])).toEqual({
      terminalOrOther: true,
      questionJobIds: ["q1"],
      progressJobIds: [],
    });
  });

  it("first progress per job wakes", () => {
    const last = new Map<string, number>();
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_000_000, 60_000)).toBe(true);
    expect(last.get("clever-blue-panda")).toBe(1_000_000);
  });

  it("second progress inside window defers", () => {
    const last = new Map<string, number>();
    shouldWakeForNotices([SEQ94_NOTICE], last, 1_000_000, 60_000);
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_030_000, 60_000)).toBe(false);
    expect(last.get("clever-blue-panda")).toBe(1_000_000);
  });

  it("progress after window wakes", () => {
    const last = new Map<string, number>();
    shouldWakeForNotices([SEQ94_NOTICE], last, 1_000_000, 60_000);
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_061_000, 60_000)).toBe(true);
    expect(last.get("clever-blue-panda")).toBe(1_061_000);
  });

  it("question in mixed batch wakes", () => {
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([progressNotice("a"), questionNotice("b")], last, 1_001_000, 60_000)).toBe(true);
  });

  it("terminal wakes inside window", () => {
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([progressNotice("a"), FAILED_NOTICE], last, 1_001_000, 60_000)).toBe(true);
  });

  it("body kind= ignored", () => {
    const notice = progressNotice("a", "kind=question\nplease answer");
    expect(parseWakeNotices([notice])).toEqual({
      terminalOrOther: false,
      questionJobIds: [],
      progressJobIds: ["a"],
    });
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([notice], last, 1_001_000, 60_000)).toBe(false);
  });

  it("running block without headers wakes", () => {
    const notice = "[Worker messages jobId=a status=running]\n\nsomething unparseable";
    expect(parseWakeNotices([notice]).terminalOrOther).toBe(true);
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([notice], last, 1_001_000, 60_000)).toBe(true);
  });

  it("non-running worker block wakes", () => {
    const notice = progressNotice("a").replace("status=running", "status=complete");
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([notice], last, 1_001_000, 60_000)).toBe(true);
  });

  it("CRLF progress-only notice still defers", () => {
    const notice = progressNotice("a").replace(/\n/g, "\r\n");
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(parseWakeNotices([notice]).progressJobIds).toEqual(["a"]);
    expect(shouldWakeForNotices([notice], last, 1_001_000, 60_000)).toBe(false);
  });

  it("one block with a progress and a question message wakes", () => {
    const notice =
      "[Worker messages jobId=a status=running]\n\n" +
      "[worker-message:m1] messageId=m1 sequence=1 sender=worker kind=progress\nworking\n\n" +
      "[worker-message:m2] messageId=m2 sequence=2 sender=worker kind=question\nmay I?";
    expect(parseWakeNotices([notice]).questionJobIds).toEqual(["a"]);
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([notice], last, 1_001_000, 60_000)).toBe(true);
  });

  it("unknown kind wakes", () => {
    const notice = progressNotice("a").replace("kind=progress", "kind=result");
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([notice], last, 1_001_000, 60_000)).toBe(true);
  });

  it("debounce 0 is legacy", () => {
    const last = new Map<string, number>([["a", 1_000_000]]);
    expect(shouldWakeForNotices([progressNotice("a")], last, 1_000_001, 0)).toBe(true);
  });

  it("with MUONROI_WAKE_ON_PROGRESS=1 reads the debounce from env with a 60s default and 0..600000 bounds", () => {
    const on = { MUONROI_WAKE_ON_PROGRESS: "1" };
    expect(getProgressWakeDebounceMs(on)).toBe(60_000);
    expect(getProgressWakeDebounceMs({ ...on, MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "0" })).toBe(0);
    expect(getProgressWakeDebounceMs({ ...on, MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "15000" })).toBe(15_000);
    expect(getProgressWakeDebounceMs({ ...on, MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "600001" })).toBe(60_000);
    expect(getProgressWakeDebounceMs({ ...on, MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "-1" })).toBe(60_000);
    expect(getProgressWakeDebounceMs({ ...on, MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "abc" })).toBe(60_000);
  });
});

// S1a (Codex model): measured on 63b5a05fece7, 10 progress-only wakes cost $2.59
// (18% of the orchestrator) and the 60s debounce deferred 0 of them. Progress
// is shown in the rail and persisted; only questions and terminal/other notices
// start a model turn. MUONROI_WAKE_ON_PROGRESS=1 restores the debounced wake.
describe("progress never wakes (default)", () => {
  it("is the default: no env yields the never-wake policy (null)", () => {
    expect(getProgressWakeDebounceMs({})).toBeNull();
    expect(getProgressWakeDebounceMs({ MUONROI_WAKE_ON_PROGRESS: "0" })).toBeNull();
    for (const v of ["false", "off", "no", "maybe"])
      expect(getProgressWakeDebounceMs({ MUONROI_WAKE_ON_PROGRESS: v })).toBeNull();
    // Same truthy vocabulary as MUONROI_END_TURN_AFTER_DISPATCH (1/true/on/yes).
    for (const v of ["1", "true", "on", "yes", " YES "])
      expect(getProgressWakeDebounceMs({ MUONROI_WAKE_ON_PROGRESS: v })).toBe(60_000);
    // The debounce knob alone no longer turns progress wakes back on.
    expect(getProgressWakeDebounceMs({ MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "0" })).toBeNull();
    expect(getProgressWakeDebounceMs({ MUONROI_PROGRESS_WAKE_DEBOUNCE_MS: "15000" })).toBeNull();
  });

  it("a first progress-only notice (seq-94 fixture) does not wake and records nothing", () => {
    const last = new Map<string, number>();
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_000_000, getProgressWakeDebounceMs({}))).toBe(false);
    expect(last.size).toBe(0);
  });

  it("many progress-only notices across jobs and time never wake", () => {
    const last = new Map<string, number>();
    for (const now of [1_000_000, 1_061_000, 2_000_000, 9_000_000])
      expect(shouldWakeForNotices([progressNotice("a"), progressNotice("b")], last, now, null)).toBe(false);
  });

  it("CRLF progress-only notice does not wake", () => {
    const notice = progressNotice("a").replace(/\n/g, "\r\n");
    expect(shouldWakeForNotices([notice], new Map(), 1_000_000, null)).toBe(false);
  });

  it("body kind=question inside a progress message does not wake", () => {
    expect(shouldWakeForNotices([progressNotice("a", "kind=question\nplease answer")], new Map(), 1, null)).toBe(false);
  });

  it("a question wakes, alone or mixed with progress", () => {
    expect(shouldWakeForNotices([questionNotice("b")], new Map(), 1, null)).toBe(true);
    expect(shouldWakeForNotices([progressNotice("a"), questionNotice("b")], new Map(), 1, null)).toBe(true);
  });

  it("a block holding progress and question messages wakes", () => {
    const notice =
      "[Worker messages jobId=a status=running]\n\n" +
      "[worker-message:m1] messageId=m1 sequence=1 sender=worker kind=progress\nworking\n\n" +
      "[worker-message:m2] messageId=m2 sequence=2 sender=worker kind=question\nmay I?";
    expect(shouldWakeForNotices([notice], new Map(), 1, null)).toBe(true);
  });

  it("terminal notices wake, alone or mixed with progress", () => {
    expect(shouldWakeForNotices([FAILED_NOTICE], new Map(), 1, null)).toBe(true);
    expect(shouldWakeForNotices([progressNotice("a"), FAILED_NOTICE], new Map(), 1, null)).toBe(true);
    expect(shouldWakeForNotices(["Background process finished: id 2"], new Map(), 1, null)).toBe(true);
  });

  it("fail-closed shapes still wake: unknown kind, non-running block, header-less running block", () => {
    expect(
      shouldWakeForNotices([progressNotice("a").replace("kind=progress", "kind=result")], new Map(), 1, null),
    ).toBe(true);
    expect(
      shouldWakeForNotices([progressNotice("a").replace("status=running", "status=complete")], new Map(), 1, null),
    ).toBe(true);
    expect(
      shouldWakeForNotices(["[Worker messages jobId=a status=running]\n\nsomething unparseable"], new Map(), 1, null),
    ).toBe(true);
  });

  it("MUONROI_WAKE_ON_PROGRESS=1 restores the debounced wake", () => {
    const debounce = getProgressWakeDebounceMs({ MUONROI_WAKE_ON_PROGRESS: "1" });
    const last = new Map<string, number>();
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_000_000, debounce)).toBe(true);
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_030_000, debounce)).toBe(false);
    expect(shouldWakeForNotices([SEQ94_NOTICE], last, 1_061_000, debounce)).toBe(true);
  });
});

describe("worker_message contract text", () => {
  it("tells workers blocked means kind=question", () => {
    const sentence =
      "If you are blocked, need a decision, input or permission, use kind=question — progress is informational and may not be read immediately.";
    const registry = readFileSync(resolve(__dirname, "../../tools/builtin-delegation-control.ts"), "utf8");
    // The worker's host grant tail (StreamRunner.setup) is built in worker-system-prompt.ts.
    const runner = readFileSync(resolve(__dirname, "../../orchestrator/worker-system-prompt.ts"), "utf8");
    expect(registry).toContain(sentence);
    expect(runner).toContain(sentence);
  });
});

describe("providerCapacityNote", () => {
  it("is silent below the provider's concurrency", () => {
    expect(providerCapacityNote({ provider: "stepfun", concurrency: 5, agents: 4 })).toBeNull();
    expect(providerCapacityNote({ provider: "x", agents: 40 })).toBeNull();
  });

  it("tells the agent the fan-out has reached the shared limit", () => {
    const note = providerCapacityNote({
      provider: "stepfun",
      concurrency: 5,
      requestsPerMinute: 100,
      tokensPerMinute: 500_000,
      agents: 7,
    });
    expect(note).toContain("7 agents (you + 6 background)");
    expect(note).toContain("5 concurrent requests / 100 requests/min / 500,000 tokens/min");
    expect(note).toMatch(/Do not launch more/);
  });
});

// The prompt rule and the CLI guard read the same number, for every provider.
describe("parallel background-agent limit", () => {
  it("leaves one concurrency slot for the main agent", () => {
    expect(maxParallelBackgroundAgents(5, {})).toBe(4);
    expect(maxParallelBackgroundAgents(1, {})).toBe(1);
  });

  it("still limits a provider that declares no concurrency", () => {
    expect(maxParallelBackgroundAgents(undefined, {})).toBe(UNDECLARED_MAX_PARALLEL_AGENTS);
  });

  it("honours the env override", () => {
    expect(maxParallelBackgroundAgents(5, { MUONROI_MAX_PARALLEL_DELEGATIONS: "2" })).toBe(2);
    expect(maxParallelBackgroundAgents(5, { MUONROI_MAX_PARALLEL_DELEGATIONS: "nope" })).toBe(4);
  });

  it("refuses with the reason and what to do instead", () => {
    const msg = parallelLimitRefusal("anthropic", 4, 4);
    expect(msg).toMatch(/^Refused: 4 background agents/);
    expect(msg).toMatch(/woken/);
  });
});

describe("buildRateLimitRule", () => {
  it("states declared limits and the parallel cap", () => {
    const rule = buildRateLimitRule({
      provider: "stepfun",
      concurrency: 5,
      requestsPerMinute: 100,
      tokensPerMinute: 500_000,
      maxParallelAgents: 4,
    });
    expect(rule).toContain("stepfun account limit: 5 concurrent requests, 100 requests/min, 500,000 tokens/min.");
    expect(rule).toContain("at most 4 background agents at once");
    expect(rule).toMatch(/do NOT respawn at once or launch probe agents/);
  });

  it("never calls an undeclared limit unlimited", () => {
    const rule = buildRateLimitRule({ provider: "deepseek", maxParallelAgents: 3 });
    expect(rule).toContain("deepseek account limit: not published — treat it as limited.");
  });
});
