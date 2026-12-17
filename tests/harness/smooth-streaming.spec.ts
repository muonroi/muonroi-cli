/**
 * smooth-streaming.spec.ts
 *
 * Scroll and key behaviour while the agent streams (Codex-style stream engine):
 * - lines are released in order: the visible fixture lines are always an
 *   in-order run of the fixture, never reordered or repeated;
 * - a one-row scroll-up during the stream is respected: no forced re-pin to the
 *   bottom, and the jump-to-latest pill is shown;
 * - End returns to the live tail and the next chunk keeps it pinned;
 * - PageUp pages the transcript even with text in the composer, and leaves that
 *   text alone.
 *
 * Geometry comes from MUONROI_HARNESS_SCROLL_GEOM=1 (`id=log` props). A one-row
 * scroll is a real mouse-wheel notch written to the child's stdin (SGR 1006
 * report), so it takes the same path a user's wheel takes.
 */

import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HarnessContext, spawnHarness } from "./helpers.js";

const FIXTURES = resolve("tests/harness/fixtures/smooth-streaming");
const FIXTURE_LINES = Array.from(
  { length: 120 },
  (_, i) => `Line ${String(i + 1).padStart(3, "0")} streams in order for the smooth streaming check.`,
);
const LINE_RE = /Line \d{3} streams in order for the smooth streaming check\./g;

type Geom = { top: number; vpH: number; scrollH: number };

describe("smooth streaming E2E", () => {
  let ctx: HarnessContext;

  function geom(): Geom | null {
    const p = ctx.driver.query("id=log")?.props;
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

  function streaming(): boolean {
    return ctx.driver.query("id=stream-live") !== null;
  }

  // One wheel notch up over the transcript, as the terminal reports it (SGR
  // 1006: button 64 = wheel up, 1-based column;row).
  function wheelUp(): void {
    ctx.proc.stdin?.write("\x1b[<64;10;6M");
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
    wheelUp();
    // Wait for the wheel to land: one row above the bottom.
    await until(
      () => {
        const g = geom();
        return g !== null && g.top < g.scrollH - g.vpH;
      },
      5_000,
      "scrollTop to leave the bottom",
    );
    const before = geom()!;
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
    wheelUp();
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
