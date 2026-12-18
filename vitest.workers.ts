import { availableParallelism } from "node:os";

/**
 * Worker count for a vitest suite: `min(cap, floor(cpus / procsPerWorker))`,
 * overridable by an env var.
 *
 * Why a cap and not "all cores": each worker re-imports the whole module graph.
 * Measured 2026-12-18 on a 20-core / 24 GB Windows dev box:
 *   unit     serial ~1150-1200 s · 8 workers 290-330 s (green 3/3) · 12 workers
 *            ran the machine out of RAM (the run was killed)
 *   harness  serial ~530 s · 2 workers 280 s · 4 workers 168-175 s · 6 workers
 *            161 s (plateau: ideal-autopilot 48 s and smooth-streaming 43 s are
 *            the critical path, so more workers only add RAM pressure)
 *
 * `procsPerWorker` counts the heavy processes one worker keeps busy. A harness
 * worker drives a spawned TUI child, so it is 2: on a 4-vCPU CI runner, 4
 * harness workers (8 busy processes) starved `ideal-halt` and
 * `point-to-existing` into first-attempt failures (CI run on de687c0e), while
 * the same specs pass serially there. Spawn-heavy tests slow down sharply once
 * every core is busy (git spawns went from ~65 ms to ~1.8 s each at 20/20).
 *
 * Set the env var to `1` to run files serially again (debugging an ordering
 * or shared-state failure).
 */
export function resolveTestWorkers(
  envName: string,
  cap: number,
  opts: { procsPerWorker?: number; env?: NodeJS.ProcessEnv; cpus?: number } = {},
): number {
  const { procsPerWorker = 1, env = process.env, cpus = availableParallelism() } = opts;
  const fallback = Math.max(1, Math.min(cap, Math.floor(cpus / procsPerWorker)));
  const raw = env[envName];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.warn(`[vitest] ${envName}=${JSON.stringify(raw)} is not a positive integer — falling back to ${fallback}`);
    return fallback;
  }
  return parsed;
}
