import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import setup, { RUN_ROOT_PREFIX, sweepStaleRunRoots } from "../fixtures/temp-root";

const KEYS = ["TEMP", "TMP", "TMPDIR"] as const;

describe("temp-root globalSetup", () => {
  const saved = KEYS.map((k) => [k, process.env[k]] as const);
  const made: string[] = [];
  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("is active for this run: workers' tmpdir() is inside a per-run root", () => {
    expect(basename(tmpdir()).startsWith(RUN_ROOT_PREFIX)).toBe(true);
  });

  it("points TEMP/TMP/TMPDIR at a fresh root, then restores them and removes the root", () => {
    const base = mkdtempSync(join(tmpdir(), "temp-root-base-"));
    made.push(base);
    for (const k of KEYS) process.env[k] = base;
    const teardown = setup();
    const root = process.env.TEMP!;
    expect(dirname(root)).toBe(base);
    expect(basename(root).startsWith(RUN_ROOT_PREFIX)).toBe(true);
    for (const k of KEYS) expect(process.env[k]).toBe(root);
    mkdirSync(join(root, "leaked-by-a-test", "nested"), { recursive: true });
    teardown();
    expect(existsSync(root)).toBe(false);
    for (const k of KEYS) expect(process.env[k]).toBe(base);
  });

  it("sweeps run roots older than a day and keeps younger ones and unrelated dirs", () => {
    const base = mkdtempSync(join(tmpdir(), "temp-root-sweep-"));
    made.push(base);
    const stale = join(base, `${RUN_ROOT_PREFIX}stale`);
    const fresh = join(base, `${RUN_ROOT_PREFIX}fresh`);
    const other = join(base, "someone-else-old");
    for (const d of [stale, fresh, other]) mkdirSync(d);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    utimesSync(other, old, old);
    expect(sweepStaleRunRoots(base)).toEqual([stale]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});
