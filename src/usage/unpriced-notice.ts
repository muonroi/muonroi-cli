import { logger } from "../utils/logger.js";

/**
 * Tell the user, once, that spend caps cannot see a model: custom provider models publish no price, so
 * the month ledger, the /ideal autopilot cap and the council budget guard all count their calls as $0.
 *
 * "Once" is keyed by the status bar's `spend_unknown` flag, which every priced-or-not call site sets
 * through `addRunSpend` and which resets with the session: pass `alreadyUnknown` as the value read
 * BEFORE this call's `addRunSpend`. Delivered on the toast channel the agent runtime already exposes
 * (a broken sink must not fail the turn, so it only logs).
 */
export function noticeFirstUnpricedSpend(
  alreadyUnknown: boolean | undefined,
  unpriced: boolean,
  modelId: string,
): void {
  if (!unpriced || alreadyUnknown === true) return;
  const text = `${modelId} has no published price: spend caps and budgets do not count it.`;
  try {
    const runtime = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent?: (e: unknown) => void }
      | undefined;
    runtime?.emitEvent?.({ t: "event", kind: "toast", level: "warn", text });
  } catch (err) {
    logger.debug("orchestrator", "unpriced spend notice emit failed", {
      modelId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
