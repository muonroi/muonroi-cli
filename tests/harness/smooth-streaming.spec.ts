/**
 * smooth-streaming.spec.ts
 *
 * Scroll and key behaviour while the agent streams (Codex-style stream engine):
 * - lines are released in order: the visible fixture lines are always an
 *   in-order run of the fixture, never reordered or repeated;
 * - a one-row scroll-up during the stream is respected: no forced re-pin to the
 *   bottom, and the jump-to-latest pill is shown;
 * - End returns to the live tail and the next chunk keeps it pinned;
 * - wheeling back down to the bottom retires the pill for good (no flicker);
 * - a tool event does not pull a reader who is one row up back to the bottom;
 * - PageUp pages the transcript even with text in the composer, and leaves that
 *   text alone.
 *
 * Geometry comes from MUONROI_HARNESS_SCROLL_GEOM=1 (`id=log` props). A one-row
 * scroll is a real mouse-wheel notch written to the child's stdin (SGR 1006
 * report), so it takes the same path a user's wheel takes.
 */

import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type CostLeakHarness, spawnCostLeakHarness } from "./cost-leak-tui-helpers.js";
import { type HarnessContext, spawnHarness } from "./helpers.js";

const FIXTURES = resolve("tests/harness/fixtures/smooth-streaming");
const FIXTURE_LINES = Array.from(
  { length: 120 },
  (_, i) => `Line ${String(i + 1).padStart(3, "0")} streams in order for the smooth streaming check.`,
);
const LINE_RE = /Line \d{3} streams in order for the smooth streaming check\./g;

type Geom = { top: number; vpH: number; scrollH: number };
type Harness = Pick<HarnessContext, "driver" | "proc">;

/** `id=log` geometry, all sampled at one instant (MUONROI_HARNESS_SCROLL_GEOM). */
function geomOf(h: Harness): Geom | null {
  const p = h.driver.query("id=log")?.props;
  if (!p || typeof p.sampledScrollTop !== "number") return null;
  return { top: p.sampledScrollTop as number, vpH: p.viewportH as number, scrollH: p.scrollHeight as number };
}

async function until(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!predicate()) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${what}`);
}

// One wheel notch over the transcript, as the terminal reports it (SGR 1006:
// button 64 = wheel up, 65 = wheel down; 1-based column;row).
function wheel(h: Harness, dir: "up" | "down"): void {
  h.proc.stdin?.write(`\x1b[<${dir === "up" ? 64 : 65};10;6M`);
}

/** `rows` wheel notches up from the bottom, and wait for them to land. */
async function wheelUpRows(h: Harness, rows: number): Promise<Geom> {
  for (let i = 0; i < rows; i++) wheel(h, "up");
  await until(
    () => {
      const g = geomOf(h);
      return g !== null && g.top <= g.scrollH - g.vpH - rows;
    },
    5_000,
    `scrollTop to move ${rows} row(s) above the bottom`,
  );
  return geomOf(h)!;
}

/** Wheel down until the log sits on its last row (overshoot is clamped). */
async function wheelDownToBottom(h: Harness): Promise<void> {
  await until(
    () => {
      const g = geomOf(h);
      if (g !== null && g.top + g.vpH >= g.scrollH) return true;
      // Text keeps arriving while the notches travel, so send a few more than
      // the distance the last sample showed.
      const gap = g ? g.scrollH - g.vpH - g.top : 0;
      for (let i = 0; i < gap + 10; i++) wheel(h, "down");
      return false;
    },
    5_000,
    "the log to reach its last row",
  );
}

// retry: 0 — this describe shares one child spawned in beforeAll and types inside each test; a retry would re-type into the same child and run a second turn, which can turn a real failure into a pass.
describe("smooth streaming E2E", { retry: 0 }, () => {
  let ctx: HarnessContext;

  const geom = () => geomOf(ctx);

  function streaming(): boolean {
    return ctx.driver.query("id=stream-live") !== null;
  }

  // Submit a prompt and wait until its reply is streaming.
  async function startTurn(text: string): Promise<void> {
    ctx.driver.type(text);
    ctx.driver.press("Enter");
    await until(streaming, 30_000, "stream-live to mount");
  }

  async function waitTurnDone(): Promise<void> {
    await until(() => !streaming(), 30_000, "stream to finish");
    await ctx.driver.wait_for({ idle: true, timeoutMs: 30_000 });
  }

  beforeAll(async () => {
    ctx = await spawnHarness({
      fixturesDir: FIXTURES,
      env: { MUONROI_SCROLL_LOCK: "1", MUONROI_HARNESS_SCROLL_GEOM: "1", MUONROI_CONTEXT_RAIL: "0" },
    });
    await ctx.driver.wait_for({ event: "input-ready", timeoutMs: 30_000 });
    await ctx.driver.wait_for({ selector: "role=textbox", timeoutMs: 10_000 });
    // Warm-up turn: pays the one-time cold import cost (see scroll-lock.spec)
    // and leaves enough transcript that every later turn overflows the log.
    await startTurn("warmup");
    await waitTurnDone();
  }, 210_000);

  afterAll(() => ctx?.cleanup());

  it("lines appear in order", async () => {
    await startTurn("stream in order");
    const samples: string[][] = [];
    while (streaming()) {
      const screen = ctx.driver.render_visual();
      const seen = screen.match(LINE_RE) ?? [];
      if (seen.length > 0) samples.push(seen.map((l) => l.trim()));
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(samples.length).toBeGreaterThan(5);
    // While the live reply is short its whole text is on screen: the last run
    // then starts at Line 001, so it is checked as a strict prefix of the fixture.
    // (The previous turn's Line 001 is 120 lines up, never on screen.)
    expect(samples.some((seen) => seen.includes(FIXTURE_LINES[0]!))).toBe(true);
    for (const seen of samples) {
      // The previous turn's reply sits above this one, so split the visible lines
      // into runs that restart at Line 001 (one run per turn). A run starting at
      // Line 001 must be a prefix of the fixture; a run cut off by the top of the
      // viewport must be a contiguous, in-order slice of it.
      const runs: string[][] = [];
      for (const line of seen) {
        if (line === FIXTURE_LINES[0] || runs.length === 0) runs.push([]);
        runs[runs.length - 1]!.push(line);
      }
      for (const run of runs) {
        const start = FIXTURE_LINES.indexOf(run[0]!);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(run).toEqual(FIXTURE_LINES.slice(start, start + run.length));
      }
    }
    await waitTurnDone();
  }, 60_000);

  it("one-row scroll-up is respected", async () => {
    await startTurn("scroll while streaming");
    await until(() => (geom()?.scrollH ?? 0) > (geom()?.vpH ?? Infinity), 10_000, "log to overflow");
    const before = await wheelUpRows(ctx, 1);
    // Five more chunks (one line each).
    await until(() => (geom()?.scrollH ?? 0) >= before.scrollH + 5, 10_000, "five more lines");
    expect(streaming()).toBe(true);
    expect(geom()!.top).toBe(before.top);
    await ctx.driver.wait_for({ selector: "id=jump-to-latest", timeoutMs: 5_000 });
    await waitTurnDone();
  }, 60_000);

  it("End resumes following", async () => {
    await startTurn("follow after end");
    await until(() => (geom()?.scrollH ?? 0) > (geom()?.vpH ?? Infinity), 10_000, "log to overflow");
    await wheelUpRows(ctx, 1);
    await ctx.driver.wait_for({ selector: "id=jump-to-latest", timeoutMs: 5_000 });
    ctx.driver.press("End");
    await ctx.driver.wait_for({ selector: "id=log props.locked=false", timeoutMs: 5_000 });
    const atEnd = geom()!;
    // The next chunk after End keeps the viewport pinned to the bottom.
    await until(() => (geom()?.scrollH ?? 0) > atEnd.scrollH, 10_000, "a chunk after End");
    expect(streaming()).toBe(true);
    const g = geom()!;
    expect(g.top + g.vpH).toBe(g.scrollH);
    expect(ctx.driver.query("id=jump-to-latest")).toBeNull();
    await waitTurnDone();
  }, 60_000);

  it("wheeling back to the bottom retires the pill without flicker", async () => {
    await startTurn("wheel back down");
    await until(() => (geom()?.scrollH ?? 0) > (geom()?.vpH ?? Infinity), 10_000, "log to overflow");
    await wheelUpRows(ctx, 1);
    await ctx.driver.wait_for({ selector: "id=jump-to-latest", timeoutMs: 5_000 });
    // Wheeling down onto the last row leaves OpenTUI's manual-scroll flag set
    // (its wheel handler sets it whenever the log overflows), so the pill must
    // follow geometry, not that flag.
    await wheelDownToBottom(ctx);
    await until(() => ctx.driver.query("id=jump-to-latest") === null, 5_000, "pill to retire");
    // About three geometry-sampler ticks (200 ms each) while text keeps arriving.
    const deadline = Date.now() + 700;
    let pillSeen = false;
    while (Date.now() < deadline) {
      if (ctx.driver.query("id=jump-to-latest") !== null) pillSeen = true;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(streaming()).toBe(true);
    expect(pillSeen).toBe(false);
    await waitTurnDone();
  }, 60_000);

  it("PageUp works with text in composer", async () => {
    await until(
      () => {
        const g = geom();
        return g !== null && g.scrollH > g.vpH && g.top + g.vpH === g.scrollH;
      },
      10_000,
      "log pinned at the bottom",
    );
    const before = geom()!;
    ctx.driver.type("abc");
    await ctx.driver.wait_for({ selector: 'id=composer value="abc"', timeoutMs: 5_000 });
    ctx.driver.press("PageUp");
    await until(() => (geom()?.top ?? before.top) < before.top, 5_000, "scrollTop to decrease");
    expect(geom()!.top).toBeLessThan(before.top);
    expect(ctx.driver.query("id=composer")?.value).toBe("abc");
  }, 30_000);
});

// Tool events call the soft scrollToBottom (showLiveToolCalls on the call,
// appendLiveToolResult on the result). With a 2-row slack it counted a reader
// one row up as "at the bottom" and pulled them back down.
//
// Script: round 1 streams text and calls a tool; round 2 holds the socket for a
// few seconds (no new rows), then calls the tool again; round 3 answers. The
// reader scrolls up one row during that pause, so the second tool call is the
// first thing that happens after the scroll: nothing else grows the log in
// between and pushes the reader further from the bottom.
const usage = {
  inputTokens: { total: 60, noCache: 60, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 40, text: 40, reasoning: undefined },
};
const textDeltas = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    type: "text-delta",
    id: "t",
    delta: `Tool round line ${String(i + 1).padStart(3, "0")} keeps the answer streaming.\n`,
  }));
const contextLoad = (id: string, revision: number) => ({
  type: "tool-call",
  toolCallId: id,
  toolName: "context_load",
  input: JSON.stringify({
    topic: "working_set",
    action: "update",
    expected_revision: revision,
    task_id: "scroll",
    goal: "Keep the reader where they are",
    open_items: [],
  }),
});
const toolCallsFinish = { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage };
const PAUSE_MS = 4_000;
// context_load is an internal tool, so its tool group is hidden from the
// transcript (src/ui/utils/internal-activity.ts), but its events still run. The
// tool-call event (showLiveToolCalls) first moves the streamed text into a
// transcript entry, so that entry appearing marks the first tool event.
const FIRST_TOOL_EVENT = 'role=listitem name~="assistant:Tool round"';

// retry: 0 — this describe shares one child spawned in beforeAll and types inside each test; a retry would re-type into the same child and run a second turn, which can turn a real failure into a pass.
describe("smooth streaming E2E: tool events", { retry: 0 }, () => {
  let h: CostLeakHarness | null = null;

  beforeAll(async () => {
    h = await spawnCostLeakHarness(
      {
        stream: [
          [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            ...textDeltas(60),
            { type: "text-end", id: "t" },
            contextLoad("ctx-1", 0),
            toolCallsFinish,
          ],
          [
            { type: "stall", stallMs: PAUSE_MS },
            { type: "stream-start", warnings: [] },
            contextLoad("ctx-2", 1),
            toolCallsFinish,
          ],
          [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            ...textDeltas(20),
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
          ],
        ],
        // Paced so the log overflows while the first round is still streaming.
        chunkDelayMs: 40,
      } as Parameters<typeof spawnCostLeakHarness>[0],
      {
        isolatedCwd: true,
        env: { MUONROI_SCROLL_LOCK: "1", MUONROI_HARNESS_SCROLL_GEOM: "1", MUONROI_CONTEXT_RAIL: "0" },
      },
    );
    await h.driver.wait_for({ event: "input-ready", timeoutMs: 60_000 });
    await h.driver.wait_for({ selector: "role=textbox", timeoutMs: 10_000 });
  }, 120_000);

  afterAll(() => h?.cleanup());

  it("a tool event does not pull a scrolled-up reader back to the bottom", async () => {
    if (!h) throw new Error("harness failed to spawn");
    const run = h;
    run.driver.type("stream, then load context");
    run.driver.press("Enter");
    await until(() => run.driver.query(FIRST_TOOL_EVENT) !== null, 120_000, "first tool event");
    // Let the first tool's result and the last geometry sample settle; the
    // second round is still paused for most of PAUSE_MS.
    await new Promise((r) => setTimeout(r, 600));
    const settled = geomOf(run);
    expect(settled).not.toBeNull();
    expect(settled!.scrollH).toBeGreaterThan(settled!.vpH);
    expect(settled!.top + settled!.vpH).toBe(settled!.scrollH);
    // Two rows, not one: at the second tool call a one-row element below the
    // reader goes away (measured: scrollHeight 66 -> 65 as the call starts), so
    // a reader one row up then really is on the last row, where following is
    // right. Two rows up stays at least one row up, which the old 2-row slack
    // counted as "at the bottom".
    const before = await wheelUpRows(run, 2);
    // Sample through the second tool call and its result, until the answer
    // round starts streaming, then about three more sampler ticks.
    const tops: number[] = [];
    const sample = () => {
      const g = geomOf(run);
      if (g) tops.push(g.top);
    };
    const answerDeadline = Date.now() + PAUSE_MS + 30_000;
    while (run.driver.query("id=stream-live") === null && Date.now() < answerDeadline) {
      sample();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(run.driver.query("id=stream-live")).not.toBeNull();
    const tail = Date.now() + 700;
    while (Date.now() < tail) {
      sample();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect([...new Set(tops)]).toEqual([before.top]);
  }, 180_000);
});

// A fenced code block streamed line by line must render one source line per
// row while it is still in the live stream view, not only after the reply is
// saved. Observed live (2026-12-17): the 5 lines below were drawn over each
// other on ONE row of `#stream-live` (" ];{srole:l"user","content:tquestion_}…").
const CODE_LINES = [
  "const buildPrompt = (question: string) => [",
  '  { role: "system", content: SYSTEM_PROMPT },',
  '  { role: "system", content: STATIC_DOCUMENTATION },',
  '  { role: "user", content: question }',
  "];",
];
const PROSE_BEFORE = "Here is the prompt builder used by the docs agent.";
const PROSE_AFTER = Array.from(
  { length: 12 },
  (_, i) => `Trailing prose line ${String(i + 1).padStart(2, "0")} follows the code block.`,
);
/** Split a line into two deltas so the live preview of an unfinished line is exercised too. */
const halves = (line: string) => {
  const mid = Math.max(1, Math.floor(line.length / 2));
  return [line.slice(0, mid), `${line.slice(mid)}\n`];
};
const codeBlockDeltas = [PROSE_BEFORE, "", "```typescript", ...CODE_LINES, "```", "", ...PROSE_AFTER].flatMap((line) =>
  halves(line).map((delta) => ({ type: "text-delta", id: "t", delta })),
);

describe("smooth streaming E2E: code block", () => {
  // Spawned inside the test, not in beforeAll: the harness config retries a
  // failed test (`retry`, vitest.harness.config.ts), and a retry re-runs only
  // the test body. With a beforeAll child the retry typed the prompt into the
  // SAME process, so one run showed the prompt and the scripted reply twice
  // (two turns; the mock repeats its last round). A fresh child per attempt
  // keeps one prompt, one turn.
  let h: CostLeakHarness | null = null;

  afterEach(() => {
    h?.cleanup();
    h = null;
  });

  it("streamed code block lines stay on their own rows", async () => {
    h = await spawnCostLeakHarness(
      {
        stream: [
          [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            ...codeBlockDeltas,
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
          ],
        ],
        // Slow enough that every intermediate shape of the block is on screen
        // for several frames while `#stream-live` is mounted.
        chunkDelayMs: 60,
      } as Parameters<typeof spawnCostLeakHarness>[0],
      { isolatedCwd: true, env: { MUONROI_CONTEXT_RAIL: "0" } },
    );
    const run = h;
    await run.driver.wait_for({ event: "input-ready", timeoutMs: 60_000 });
    await run.driver.wait_for({ selector: "role=textbox", timeoutMs: 10_000 });
    const live = () => run.driver.query("id=stream-live") !== null;
    run.driver.type("show the prompt builder");
    run.driver.press("Enter");
    await until(live, 60_000, "stream-live to mount");

    // Sample the visual grid while the reply streams. Once the last code line
    // has been released (the first trailing prose line is on screen), every
    // code line must sit on a row of its own, character for character.
    const bad: string[] = [];
    let checked = 0;
    while (live()) {
      const screen = run.driver.render_visual();
      const rows = screen.split("\n");
      // Every frame: a row showing code is one code line, or the unfinished
      // prefix of one (the live preview), never fragments of several.
      for (const r of rows) {
        if (!/role|buildPrompt|\];/.test(r)) continue;
        const shown = r
          .split("│")[0]!
          .replace(/[\u2580-\u259f]/g, "")
          .trim();
        if (!CODE_LINES.some((l) => l.trim().startsWith(shown))) bad.push(`garbled row ${JSON.stringify(shown)}`);
      }
      if (rows.some((r) => r.includes(PROSE_AFTER[0]!))) {
        checked++;
        const missing = CODE_LINES.filter((l) => !rows.some((r) => r.includes(l)));
        if (missing.length > 0) bad.push(`missing ${JSON.stringify(missing)} in:\n${screen}`);
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    // Zero here means render_visual() never showed the prose after the block
    // while it streamed, i.e. the visual frames went stale mid-stream.
    expect(checked).toBeGreaterThan(3);
    expect(bad.slice(0, 1)).toEqual([]);

    // Saved message: the same block on 5 rows, and the prompt sent once.
    await run.driver.wait_for({ idle: true, timeoutMs: 30_000 });
    const rows = run.driver.render_visual().split("\n");
    for (const l of CODE_LINES) expect(rows.some((r) => r.includes(l))).toBe(true);
    expect(rows.filter((r) => r.includes("show the prompt builder"))).toHaveLength(1);
  }, 180_000);
});
