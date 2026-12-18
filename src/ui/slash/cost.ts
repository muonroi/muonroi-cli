/**
 * src/ui/slash/cost.ts
 *
 * /cost slash command handler (USAGE-08).
 * Prints current status-bar contents: model, tier, tokens, USD run / session / detached jobs, USD/month.
 * Reads directly from statusBarStore.getState() — works even without an active run.
 *
 * Self-registers on module import.
 */

import { healthDetailed } from "../../ee/health.js";
import { getDefaultEEClient } from "../../ee/intercept.js";
import { statusBarStore } from "../../state/status-bar-store.js";
import { logger } from "../../utils/logger.js";
import { handleCouncilCost } from "./council-cost.js";
import type { SlashHandler } from "./registry.js";
import { registerSlash } from "./registry.js";

export const handleCostSlash: SlashHandler = async (args, ctx) => {
  // S10 — `/cost --council [sessionId]` swaps the status-bar dump for the
  // per-phase / per-speaker council breakdown. Kept as a flag on /cost rather
  // than a new command: it answers the same question, just scoped to a debate.
  const councilIdx = args.indexOf("--council");
  if (councilIdx >= 0) {
    return handleCouncilCost(args[councilIdx + 1]?.trim() || ctx?.sessionId);
  }
  const s = statusBarStore.getState();
  const unpriced = s.spend_unknown === true || s.session_spend_unknown === true;
  const lines = [
    `Provider: ${s.provider || "(none)"}`,
    `Model:    ${s.model || "(none)"}`,
    `Tier:     ${s.tier}`,
    `Tokens:   ${s.in_tokens} in / ${s.out_tokens} out`,
    // Run = this process (restarts on resume); Session = the whole session chain
    // incl. prior runs and detached jobs; Detached = background worker/council jobs.
    `Run:      ${s.spend_unknown ? "unknown (a model in this run publishes no price)" : `$${s.session_usd.toFixed(4)}`} (this process)`,
    `Session:  ${s.spend_unknown || s.session_spend_unknown ? "unknown (includes a model with no published price)" : s.session_total_usd === undefined ? "(not loaded)" : `$${s.session_total_usd.toFixed(4)} (incl. detached jobs)`}`,
    `Detached: ${s.detached_usd === undefined ? "(not loaded)" : `$${s.detached_usd.toFixed(4)} (background jobs of this session)`}${unpriced ? " (excludes unpriced models)" : ""}`,
    `Month:    $${s.month_usd.toFixed(4)} / $${s.cap_usd.toFixed(2)} (${s.current_pct.toFixed(1)}%)${unpriced ? " (excludes unpriced models; spend caps do not count them)" : ""}`,
  ];

  // EE health + activity pulse
  try {
    const h = await healthDetailed();
    const modeLabel = h.mode === "thin-client" ? "Thin Client → VPS" : "Local";
    const statusIcon = h.ok ? "✓" : "✗";
    lines.push("");
    lines.push("**EE Health**");
    lines.push(
      `  ${statusIcon} Mode: ${modeLabel}  |  Circuit: ${h.circuit}  |  Server: ${h.components.server.ok ? "UP" : `DOWN (${h.components.server.status})`}`,
    );
    if (h.components.gates) {
      lines.push(`  Gates: ${h.components.gates.ok ? "UP" : `DOWN (${h.components.gates.status})`}`);
    }
  } catch (err) {
    logger.debug("ui", "/cost: EE health check failed; shown as unreachable", {
      error: err instanceof Error ? err.message : String(err),
    });
    lines.push("");
    lines.push("**EE Health**");
    lines.push("  ✗ Unreachable");
  }

  try {
    const ee = await getDefaultEEClient().stats();
    if (ee) {
      lines.push("**EE Activity**");
      lines.push(
        `  Intercepts: ${ee.totalIntercepts}  |  Suggestions: ${ee.suggestions}  |  Lessons: ${ee.lessonsStored ?? 0}`,
      );
    }
  } catch (err) {
    // EE unreachable: the activity block is optional, so it is left out.
    logger.debug("ui", "/cost: EE stats unavailable; activity block omitted", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return lines.join("\n");
};

// Self-register on module import
registerSlash("cost", handleCostSlash);
