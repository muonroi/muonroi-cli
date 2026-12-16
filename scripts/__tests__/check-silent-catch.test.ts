/**
 * No Silent Catch ratchet (scripts/check-silent-catch.ts). Per-file counts of
 * silent error handlers in production src are pinned in a committed baseline;
 * a push may only hold or lower them.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup";
import {
  BASELINE_REL,
  compareToBaseline,
  countByFile,
  isProductionSource,
  planBaselineUpdate,
  runCheck,
  scanSource,
} from "../check-silent-catch.js";

describe("check-silent-catch — detection", () => {
  it.each([
    ["try { a(); } catch {}", "empty-catch"],
    ["try { a(); } catch (e) {\n  /* ignore */\n}", "empty-catch"],
    ["p.catch(() => {});", "empty-promise-catch"],
    ["p.catch(() => undefined);", "empty-promise-catch"],
    ["try { a(); } catch { return null; }", "return-only-catch"],
  ])("detects %j", (code, kind) => {
    const hits = scanSource("src/x.ts", `${code}\n`);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ file: "src/x.ts", line: 1, kind });
  });

  it.each([
    "try { a(); } catch (e) { logger.warn('orchestrator', 'a failed', { error: String(e) }); }",
    "try { a(); } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }",
    "p.catch((e) => log.warn('x', e));",
    "try { a(); } catch (e) { throw new Wrapped(e); }",
  ])("ignores a handler with a statement: %j", (code) => {
    expect(scanSource("src/x.ts", `${code}\n`)).toEqual([]);
  });

  it("scans production src only", () => {
    expect(isProductionSource("src/orchestrator/compaction.ts")).toBe(true);
    expect(isProductionSource("src/ui/app.tsx")).toBe(true);
    expect(isProductionSource("src/orchestrator/compaction.test.ts")).toBe(false);
    expect(isProductionSource("src/ui/x.spec.tsx")).toBe(false);
    expect(isProductionSource("src/orchestrator/__tests__/a.ts")).toBe(false);
    expect(isProductionSource("src/__test-stubs__/cleanup.ts")).toBe(false);
    expect(isProductionSource("src/__test-helpers__/h.ts")).toBe(false);
    expect(isProductionSource("src/x.md")).toBe(false);
    expect(isProductionSource("scripts/a.ts")).toBe(false);
  });
});

describe("check-silent-catch — ratchet", () => {
  const two = scanSource("src/a.ts", "try { a(); } catch {}\np.catch(() => {});\n");

  it("count increase fails and names file:line of every handler in that file", () => {
    const r = compareToBaseline(two, { "src/a.ts": 1 });
    expect(r.violations).toEqual([{ file: "src/a.ts", count: 2, allowed: 1, lines: [1, 2] }]);
  });

  it("equal or lower counts pass and lower ones are reported as improved", () => {
    expect(compareToBaseline(two, { "src/a.ts": 2 }).violations).toEqual([]);
    const r = compareToBaseline(two, { "src/a.ts": 5, "src/gone.ts": 3 });
    expect(r.violations).toEqual([]);
    expect(r.improved).toEqual(["src/a.ts: 5 -> 2", "src/gone.ts: 3 -> 0"]);
  });

  it("a new file with handlers fails", () => {
    const r = compareToBaseline(two, {});
    expect(r.violations).toEqual([{ file: "src/a.ts", count: 2, allowed: 0, lines: [1, 2] }]);
  });

  it("--update-baseline may only lower the total unless forced", () => {
    const counts = countByFile(two);
    expect(planBaselineUpdate(counts, { "src/a.ts": 3 }, false)).toMatchObject({ ok: true, before: 3, after: 2 });
    expect(planBaselineUpdate(counts, { "src/a.ts": 1 }, false)).toMatchObject({ ok: false, before: 1, after: 2 });
    expect(planBaselineUpdate(counts, { "src/a.ts": 1 }, true)).toMatchObject({ ok: true, before: 1, after: 2 });
  });
});

describe("check-silent-catch — CLI over a repo root", () => {
  let root: string;
  const put = (rel: string, body: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "silent-catch-"));
    mkdirSync(join(root, "scripts"));
    put("src/a.ts", "try { a(); } catch {}\n");
    put("src/a.test.ts", "try { a(); } catch {}\n");
  });
  afterEach(() => bestEffortRemoveSync(root, "check-silent-catch.test.ts"));

  it("writes a baseline, passes against it, and fails with file:line on a new handler", () => {
    const init = runCheck(root, ["--update-baseline", "--force"]);
    expect(init.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8"))).toEqual({ "src/a.ts": 1 });

    expect(runCheck(root, []).exitCode).toBe(0);

    put("src/b.ts", "x();\np.catch(() => undefined);\n");
    const bad = runCheck(root, []);
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("src/b.ts:2");
  });

  it("refuses to raise the baseline total without --force", () => {
    expect(runCheck(root, ["--update-baseline", "--force"]).exitCode).toBe(0);
    put("src/b.ts", "try { b(); } catch {}\n");
    const r = runCheck(root, ["--update-baseline"]);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8"))).toEqual({ "src/a.ts": 1 });
  });

  it("a missing baseline fails instead of passing everything", () => {
    expect(existsSync(join(root, BASELINE_REL))).toBe(false);
    expect(runCheck(root, []).exitCode).toBe(1);
  });
});
