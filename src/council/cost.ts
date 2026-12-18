/**
 * src/council/cost.ts — FC3: per-council spend visibility and budget guard.
 *
 * One council's cost is the sum of every call made through its `CouncilLLM`
 * (generate / structured / debate / research), priced from the model catalog by
 * the same formula `recordCouncilUsage` feeds the StatusBar with — never a second
 * price table. Work the council delegates to an isolated sub-agent (`runIsolatedTask`:
 * isolated research and the grounding-verify pass) IS included: the sub-agent runner
 * records that usage to the session and hands the same figures back on
 * `ToolResult.usage`, which runDebate adds here (phases `research_isolated` /
 * `grounding_verify`) without recording it a second time. Not attributable: a
 * sub-agent run that returns no usage (batch-API path, background delegations) or
 * that finishes after its deadline was raced.
 *
 * The budget guard never aborts a call: it only lets the debate loop decline to
 * START optional work once spend passes the budget. Synthesis always runs, and a
 * budget stop is not a degraded run (F3).
 */

import { getModelInfo } from "../models/registry.js";
import { hasUnknownPrice } from "../providers/custom/catalog.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { loadUserSettings } from "../utils/settings.js";
import type { CouncilBudgetGuard, CouncilBudgetStop, CouncilCost, CouncilStats } from "./types.js";

/** Default per-council budget in USD (setting `councilMaxUsd`, env `MUONROI_COUNCIL_MAX_USD`). */
export const DEFAULT_COUNCIL_MAX_USD = 2.5;

export interface CouncilCallUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

/**
 * USD for one call, from catalog prices (per million tokens). Cached input bills
 * at the cached rate (catalog value, else a tenth of the input rate); the rest of
 * the input at the input rate. A model missing from the catalog costs 0 — the same
 * "no price, no figure" rule the StatusBar mirror already follows.
 */
export function councilCallCostUsd(modelId: string, usage: CouncilCallUsage): number {
  const info = getModelInfo(modelId);
  const priceIn = info?.inputPrice ?? 0;
  const priceCached = info?.cachedInputPrice ?? priceIn * 0.1;
  const priceOut = info?.outputPrice ?? 0;
  const nonCachedInput = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const micros = nonCachedInput * priceIn + usage.cachedInputTokens * priceCached + usage.outputTokens * priceOut;
  return micros / 1_000_000;
}

/** True when the model publishes no price (custom provider): its call cost is unknown, not 0. */
export function isCouncilCallUnpriced(modelId: string): boolean {
  return hasUnknownPrice(getModelInfo(modelId));
}

export function emptyCouncilCost(): CouncilCost {
  return { usd: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byPhase: {} };
}

/** Add one paid call to the stats object the council's LLM bills into. */
export function addCouncilCallCost(stats: CouncilStats, phase: string, modelId: string, usage: CouncilCallUsage): void {
  const cost = (stats.cost ??= emptyCouncilCost());
  const usd = councilCallCostUsd(modelId, usage);
  cost.usd += usd;
  cost.inputTokens += usage.inputTokens;
  cost.cachedInputTokens += usage.cachedInputTokens;
  cost.outputTokens += usage.outputTokens;
  if (isCouncilCallUnpriced(modelId)) {
    cost.unpricedCalls = (cost.unpricedCalls ?? 0) + 1;
    cost.unpriced = true;
  }
  const bucket = (cost.byPhase[phase] ??= { usd: 0, calls: 0 });
  bucket.usd += usd;
  bucket.calls += 1;
}

/** Deep copy so a later call cannot mutate a snapshot a record already holds. */
export function snapshotCouncilCost(stats: CouncilStats): CouncilCost {
  const cost = stats.cost ?? emptyCouncilCost();
  return { ...cost, byPhase: Object.fromEntries(Object.entries(cost.byPhase).map(([k, v]) => [k, { ...v }])) };
}

function unpricedDelta(before: CouncilCost, after: CouncilCost): Pick<CouncilCost, "unpricedCalls" | "unpriced"> {
  const calls = (after.unpricedCalls ?? 0) - (before.unpricedCalls ?? 0);
  return calls > 0 ? { unpricedCalls: calls, unpriced: true } : {};
}

/** What was spent between two snapshots of the same stats object. */
export function councilCostDelta(before: CouncilCost | undefined, after: CouncilCost): CouncilCost {
  if (!before) return after;
  const byPhase: CouncilCost["byPhase"] = {};
  for (const [k, v] of Object.entries(after.byPhase)) {
    const b = before.byPhase[k];
    const usd = v.usd - (b?.usd ?? 0);
    const calls = v.calls - (b?.calls ?? 0);
    if (calls > 0 || usd > 0) byPhase[k] = { usd, calls };
  }
  return {
    usd: after.usd - before.usd,
    inputTokens: after.inputTokens - before.inputTokens,
    cachedInputTokens: after.cachedInputTokens - before.cachedInputTokens,
    outputTokens: after.outputTokens - before.outputTokens,
    byPhase,
    ...unpricedDelta(before, after),
  };
}

/**
 * Per-council budget in USD. Precedence: env `MUONROI_COUNCIL_MAX_USD` → user
 * setting `councilMaxUsd` → 2.50 (0 inside an `/ideal` run, which has no limits by default).
 * `0` disables the guard. Unparseable or negative
 * values are ignored (fall through to the next source).
 */
export function resolveCouncilMaxUsd(): number {
  const parse = (v: unknown): number | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const fromEnv = parse(process.env.MUONROI_COUNCIL_MAX_USD);
  if (fromEnv !== undefined) return fromEnv;
  const fromSettings = parse(loadUserSettings().councilMaxUsd);
  if (fromSettings !== undefined) return fromSettings;
  // `/ideal` has no limits (user decision, see utils/ideal-run-scope.ts): its default is
  // "disabled". Only an explicit env/setting value above puts a budget on an /ideal council.
  if (isIdealRunUnlimited()) return 0;
  return DEFAULT_COUNCIL_MAX_USD;
}

/**
 * Budget guard for ONE council. Spend is measured from the stats object's total at
 * creation, so a stats object shared across councils (the product loop) still
 * budgets each council on its own. `budgetUsd <= 0` disables it.
 */
export function createCouncilBudgetGuard(
  stats: CouncilStats,
  budgetUsd: number = resolveCouncilMaxUsd(),
): CouncilBudgetGuard {
  const baseline = stats.cost?.usd ?? 0;
  const spent = () => (stats.cost?.usd ?? 0) - baseline;
  let stop: CouncilBudgetStop | undefined;
  return {
    exceeded: () => budgetUsd > 0 && spent() > budgetUsd,
    skip(what: string) {
      if (!stop) stop = { atUsd: spent(), budgetUsd, skipped: [] };
      if (!stop.skipped.includes(what)) stop.skipped.push(what);
    },
    stop: () => (stop ? { ...stop, skipped: [...stop.skipped] } : undefined),
  };
}

/**
 * The one result line: `Council cost: $0.97 (cache 41%)`, plus the budget stop when
 * optional work was skipped. Empty when the council made no priced call.
 */
export function formatCouncilCostLine(cost: CouncilCost | undefined, budgetStop?: CouncilBudgetStop): string {
  if (!cost || (cost.usd <= 0 && cost.inputTokens <= 0)) return "";
  const cachePct = cost.inputTokens > 0 ? Math.round((cost.cachedInputTokens / cost.inputTokens) * 100) : 0;
  // Same rule as the status bar: any unpriced call makes the figure unknown, never a partial $.
  const base = cost.unpriced
    ? `Council cost: unknown (unpriced model; cache ${cachePct}%)`
    : `Council cost: $${cost.usd.toFixed(2)} (cache ${cachePct}%)`;
  if (!budgetStop) return base;
  return `${base} — budget $${budgetStop.budgetUsd.toFixed(2)} exceeded at $${budgetStop.atUsd.toFixed(2)}; skipped: ${budgetStop.skipped.join(", ")}`;
}

/** Add the cost line under a council result (e.g. the synthesis spliced into `convene_council`). */
export function appendCouncilCostLine(text: string, line: string): string {
  return line ? `${text}\n\n${line}` : text;
}
