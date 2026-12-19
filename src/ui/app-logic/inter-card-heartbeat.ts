/**
 * app-logic/inter-card-heartbeat.ts — one job: define the inter-card heartbeat entry's shape and its
 * tick ceiling, shared by useAppLogic's heartbeat (tick + teardown) and the live-turn loop appender.
 */
/**
 * Shape of the inter-card heartbeat entry ("⏳ <label>... elapsed Ns"). Module
 * scope so both the tick and the teardown match on exactly the same pattern —
 * they drifted apart before, which is how frozen copies survived a clear.
 */
export const HEARTBEAT_RE = /^⏳ .*\.\.\. elapsed \d+s\s*$/;

/**
 * Hard ceiling on how long a heartbeat may tick. It exists to bound the damage
 * of a MISSED clear, not to replace one: past this the run is either finished
 * or genuinely wedged, and either way "elapsed 8113s" tells the user nothing
 * true. Session 0e2ef2d2b869 ticked for 2h15m after its council had already
 * completed, which read as a hang.
 */
export const HEARTBEAT_MAX_MS = 10 * 60 * 1000;
