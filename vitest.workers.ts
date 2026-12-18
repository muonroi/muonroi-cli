import { availableParallelism } from "node:os";

/**
 * Worker count for a vitest suite: `min(cap, cpus)`, overridable by an env var.
 *
 * Why a cap and not "all cores": each worker re-imports the whole module graph.
 * Measured 2026-12-18 on a 20-core / 24 GB Windows dev box:
 *   unit     serial ~1150-1200 s · 8 workers 296-330 s (green 2/2) · 12 workers
 *            ran the machine out of RAM (the run was killed)
 *   harness  serial ~530 s · 2 workers 280 s · 4 workers 168 s · 6 workers 161 s
 *            (plateau: ideal-autopilot 48 s and smooth-streaming 43 s are the
 *            critical path, so more workers only add RAM pressure)
 * `cpus` keeps small CI runners (2-4 cores) from being over-subscribed:
 * spawn-heavy tests slow down sharply once every core is busy (git spawns went
 * from ~65 ms to ~1.8 s each at 20/20 cores busy).
 *
 * Set the env var to `1` to run files serially again (debugging an ordering
 * or shared-state failure).
 */
export function resolveTestWorkers(
  envName: string,
  cap: number,
  env: NodeJS.ProcessEnv = process.env,
  cpus: number = availableParallelism(),
): number {
  const fallback = Math.max(1, Math.min(cap, cpus));
  const raw = env[envName];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.warn(`[vitest] ${envName}=${JSON.stringify(raw)} is not a positive integer — falling back to ${fallback}`);
    return fallback;
  }
  return parsed;
}
