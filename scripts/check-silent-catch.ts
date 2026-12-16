/**
 * scripts/check-silent-catch.ts
 *
 * No Silent Catch ratchet. Counts silent error handlers (`catch {}`,
 * `.catch(() => {})`, `.catch(() => undefined)`, `catch { return null; }`) in
 * production `src/**\/*.{ts,tsx}` per file and compares them with the committed
 * baseline `scripts/.silent-catch-baseline.json`. A file whose count rises, or
 * a new file with any, fails — so the backlog only burns down.
 *
 * Detection is `scanSilentCatches` from src/tools/empty-catch-scan.ts (the same
 * detector the write/edit host warning uses), with return-only handlers on.
 *
 * Usage:
 *   bun scripts/check-silent-catch.ts                            # check (exit 1 on regression)
 *   bun scripts/check-silent-catch.ts --update-baseline          # rewrite; total may only go down
 *   bun scripts/check-silent-catch.ts --update-baseline --force  # rewrite even if the total rises
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type QualityWarning, scanSilentCatches } from "../src/tools/empty-catch-scan.js";

export const BASELINE_REL = "scripts/.silent-catch-baseline.json";

export interface Hit {
  file: string;
  line: number;
  kind: QualityWarning["kind"];
  snippet: string;
}

/** Per-file handler counts, keyed by repo-relative forward-slash path. */
export type Baseline = Record<string, number>;

export interface Violation {
  file: string;
  count: number;
  allowed: number;
  /** Every handler line in the file — the ratchet cannot tell which one is new. */
  lines: number[];
}

const TEST_DIRS = new Set(["__tests__", "__test-stubs__", "__test-helpers__", "__mocks__"]);

export function isProductionSource(rel: string): boolean {
  if (!rel.startsWith("src/") || !/\.tsx?$/.test(rel) || rel.endsWith(".d.ts")) return false;
  if (/\.(test|spec)\.tsx?$/.test(rel)) return false;
  return !rel.split("/").some((seg) => TEST_DIRS.has(seg));
}

export function scanSource(rel: string, src: string): Hit[] {
  return scanSilentCatches(rel, src, { includeReturnOnly: true }).map((w) => ({
    file: rel,
    line: w.line,
    kind: w.kind,
    snippet: w.snippet,
  }));
}

export function countByFile(hits: readonly Hit[]): Baseline {
  const counts: Baseline = {};
  for (const h of hits) counts[h.file] = (counts[h.file] ?? 0) + 1;
  return counts;
}

const total = (b: Baseline) => Object.values(b).reduce((s, n) => s + n, 0);
const sortedBaseline = (b: Baseline): Baseline =>
  Object.fromEntries(Object.entries(b).sort(([a], [c]) => a.localeCompare(c)));

export function compareToBaseline(
  hits: readonly Hit[],
  baseline: Baseline,
): { violations: Violation[]; improved: string[] } {
  const counts = countByFile(hits);
  const violations: Violation[] = [];
  for (const [file, count] of Object.entries(counts)) {
    const allowed = baseline[file] ?? 0;
    if (count > allowed)
      violations.push({ file, count, allowed, lines: hits.filter((h) => h.file === file).map((h) => h.line) });
  }
  const improved: string[] = [];
  for (const [file, allowed] of Object.entries(baseline)) {
    const now = counts[file] ?? 0;
    if (now < allowed) improved.push(`${file}: ${allowed} -> ${now}`);
  }
  return { violations, improved };
}

export function planBaselineUpdate(
  counts: Baseline,
  previous: Baseline,
  force: boolean,
): { ok: boolean; before: number; after: number; baseline: Baseline } {
  const before = total(previous);
  const after = total(counts);
  return { ok: force || after <= before, before, after, baseline: sortedBaseline(counts) };
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "node_modules") walk(full, out);
    } else out.push(full);
  }
  return out;
}

export function scanRepo(repoRoot: string): Hit[] {
  const hits: Hit[] = [];
  for (const full of walk(join(repoRoot, "src"))) {
    const rel = relative(repoRoot, full).replace(/\\/g, "/");
    if (isProductionSource(rel)) hits.push(...scanSource(rel, readFileSync(full, "utf8")));
  }
  return hits;
}

/** The whole CLI as a function of (root, argv) so tests drive it without a child process. */
export function runCheck(repoRoot: string, argv: readonly string[]): { exitCode: number; output: string } {
  const out: string[] = [];
  const baselinePath = join(repoRoot, BASELINE_REL);
  const hits = scanRepo(repoRoot);
  const previous: Baseline | null = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;

  if (argv.includes("--update-baseline")) {
    const plan = planBaselineUpdate(countByFile(hits), previous ?? {}, argv.includes("--force") || previous === null);
    if (!plan.ok) {
      out.push(
        `[check-silent-catch] refusing to raise the baseline total ${plan.before} -> ${plan.after}. Log the new handler(s) instead, or pass --force.`,
      );
      return { exitCode: 1, output: out.join("\n") };
    }
    writeFileSync(baselinePath, `${JSON.stringify(plan.baseline, null, 2)}\n`);
    out.push(
      `[check-silent-catch] baseline written: ${plan.after} handler(s) in ${Object.keys(plan.baseline).length} file(s) (was ${plan.before}).`,
    );
    return { exitCode: 0, output: out.join("\n") };
  }

  if (previous === null) {
    out.push(`[check-silent-catch] no baseline at ${BASELINE_REL} — run with --update-baseline.`);
    return { exitCode: 1, output: out.join("\n") };
  }
  const { violations, improved } = compareToBaseline(hits, previous);
  out.push(`[check-silent-catch] ${hits.length} silent handler(s) in src (baseline ${total(previous)}).`);
  for (const line of improved) out.push(`  improved (run --update-baseline to tighten): ${line}`);
  if (violations.length === 0) {
    out.push("[check-silent-catch] OK — no file gained a silent catch.");
    return { exitCode: 0, output: out.join("\n") };
  }
  out.push(
    "[check-silent-catch] FAIL — silent error handler(s) added. Log module, operation and err.message (debug level + a reason for an intentional ignore):",
  );
  for (const v of violations) {
    out.push(`  ${v.file}: ${v.count} > baseline ${v.allowed}`);
    for (const h of hits.filter((x) => x.file === v.file)) out.push(`    ${h.file}:${h.line}  ${h.kind}  ${h.snippet}`);
  }
  return { exitCode: 1, output: out.join("\n") };
}

if (import.meta.main) {
  const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  const { exitCode, output } = runCheck(repoRoot, process.argv.slice(2));
  (exitCode === 0 ? console.log : console.error)(output);
  process.exit(exitCode);
}
