/**
 * Vitest globalSetup: give each test run one temp root and remove it when the run ends.
 *
 * On 2026-12-18 %TEMP% held 50,522 entries, 44,358 of them dirs tests had mkdtemp'd and never
 * removed (13,322 `muonroi-test-home-<pid>` from vitest-setup.ts alone); one
 * `vitest run src/orchestrator` added 223 more, and C: reached 0 bytes free. Pointing
 * TEMP/TMP/TMPDIR (what os.tmpdir() reads) at a per-run root here, in the main process before any
 * worker is spawned, puts every worker's mkdtemp, the pinned test home and every child process
 * those tests spawn inside it. Teardown runs in the main process, so it does not depend on
 * worker exit hooks (forked workers are killed, not exited: a per-worker `process.on("exit")`
 * cleanup left 177 roots behind in one run).
 *
 * Roots from runs that never reached teardown (Ctrl-C, a crash) are swept once they are a day old;
 * younger ones may belong to a run still in progress and are left alone.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const RUN_ROOT_PREFIX = "muonroi-test-run-";
const TEMP_KEYS = ["TEMP", "TMP", "TMPDIR"] as const;
const STALE_MS = 24 * 60 * 60 * 1000;

function removeDir(dir: string, why: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    console.error(`[temp-root] could not remove ${why} ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function sweepStaleRunRoots(base: string, now = Date.now()): string[] {
  const swept: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (err) {
    console.error(`[temp-root] could not list ${base}: ${err instanceof Error ? err.message : String(err)}`);
    return swept;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUN_ROOT_PREFIX)) continue;
    const dir = path.join(base, entry.name);
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(dir).mtimeMs;
    } catch (err) {
      console.error(`[temp-root] could not stat ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (now - mtimeMs < STALE_MS) continue;
    removeDir(dir, "stale run root");
    swept.push(dir);
  }
  return swept;
}

export default function setup(): () => void {
  const base = os.tmpdir();
  sweepStaleRunRoots(base);
  const root = fs.mkdtempSync(path.join(base, RUN_ROOT_PREFIX));
  const previous = TEMP_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of TEMP_KEYS) process.env[key] = root;
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeDir(root, "run root");
  };
}
