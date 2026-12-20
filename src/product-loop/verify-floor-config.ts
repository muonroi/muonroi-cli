/**
 * src/product-loop/verify-floor-config.ts
 *
 * Read the deterministic verify floor's env gates: the whole floor
 * (`MUONROI_SPRINT_VERIFY_FLOOR`), the test tier (`MUONROI_SPRINT_FLOOR_TESTS`),
 * the per-command timeout (`MUONROI_SPRINT_FLOOR_TIMEOUT_MS`) and whether style
 * gates block (`MUONROI_SPRINT_FLOOR_STYLE_GATES`). Split out of `verify-floor.ts`
 * (plan: docs/superpowers/plans/2026-12-20-verify-floor-split.md).
 */

/** Per-command wall-clock budget. Mirrors the verify watchdog's 10-minute default. */
const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

function envDisabled(name: string): boolean {
  const v = process.env[name];
  return v === "0" || (typeof v === "string" && v.toLowerCase() === "false");
}

/**
 * Whole-floor gate. Default ON — the floor is the point, so it must not be
 * opt-in. `MUONROI_SPRINT_VERIFY_FLOOR=0` disables it for an emergency bypass.
 */
export function isFloorEnabled(forceEnable?: boolean): boolean {
  if (forceEnable === true) return true;
  return !envDisabled("MUONROI_SPRINT_VERIFY_FLOOR");
}

/**
 * Test-tier gate. Default ON. `MUONROI_SPRINT_FLOOR_TESTS=0` drops the floor to
 * build/typecheck only — much faster, but a resulting PASS then rests on zero
 * executed tests, which `formatFloorDetail` states explicitly so the weaker
 * guarantee is never invisible.
 */
export function areFloorTestsEnabled(): boolean {
  return !envDisabled("MUONROI_SPRINT_FLOOR_TESTS");
}

export function getFloorTimeoutMs(): number {
  const raw = process.env.MUONROI_SPRINT_FLOOR_TIMEOUT_MS;
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return DEFAULT_COMMAND_TIMEOUT_MS;
}

export function areStyleGatesBlocking(): boolean {
  const v = process.env.MUONROI_SPRINT_FLOOR_STYLE_GATES;
  return v === "1" || (typeof v === "string" && v.toLowerCase() === "true");
}
