/**
 * R35 — the fixed output language of a contract council.
 *
 * A contract council has a caller-owned output format (`synthesisOutputContract`:
 * detached / returnOnly advice, plan review). Its topic is machine-built, so the
 * "auto" language rule — "match the user's language in the brief" — has nothing
 * human to match and drifts. Probe 5 flipped a plan-review verdict to Vietnamese
 * through debatePlan.intentSummary ("in the user's language") while probes 3/4/6
 * were English for the same job.
 *
 * Order: the councilLanguage setting when the user set a concrete one; else the
 * language the caller passed explicitly (e.g. the parent session's user
 * language, when the delegation carries it); else English. "auto" never
 * survives — it is the inference this exists to stop.
 */

import { normalizeCouncilLanguage } from "../utils/settings.js";

/**
 * @param setting   the normalized councilLanguage setting (`getCouncilLanguage()`).
 * @param callerLanguage the caller's explicit output language, if any.
 */
export function resolveContractCouncilLanguage(setting: string, callerLanguage?: string): string {
  const fromSetting = normalizeCouncilLanguage(setting);
  if (fromSetting !== "auto") return fromSetting;
  const fromCaller = normalizeCouncilLanguage(callerLanguage);
  if (fromCaller !== "auto") return fromCaller;
  return "english";
}
