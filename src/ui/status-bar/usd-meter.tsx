/**
 * src/ui/status-bar/usd-meter.tsx
 *
 * USD meter sub-component: run spend (and, once known, the session total incl.
 * prior runs and detached jobs) with threshold color escalation.
 * white < 50%, cyan >= 50%, yellow >= 80%, red >= 100%. The month total is
 * intentionally NOT shown here (redundant on the status bar); it remains in the
 * store and is surfaced on demand via `/cost`.
 */

import * as React from "react";

export interface UsdMeterProps {
  session_usd: number;
  /** Session-chain total; omitted from the text when unknown or equal to the run (new session). */
  session_total_usd?: number;
  /** An unpriced (custom provider) call happened in this run: render `unknown`. */
  spend_unknown?: boolean;
  /** The session total includes an unpriced model from before this run: render `Session unknown`. */
  session_spend_unknown?: boolean;
  current_pct: number;
  label?: string;
}

/** Meter text; the status bar budgets its width from this exact string. */
export function formatSpend(
  label: string,
  runUsd: number,
  sessionTotalUsd: number | undefined,
  unknown = false,
  sessionUnknown = false,
): string {
  // An unpriced call in this run makes both figures lower bounds: show neither rather than a misleading $0.
  if (unknown) return `${label} unknown`;
  const run = `${label} $${runUsd.toFixed(2)}`;
  // Earlier (resumed) usage included an unpriced model: only the Session total is unknown.
  if (sessionUnknown) return `${run} · Session unknown`;
  if (sessionTotalUsd === undefined) return run;
  const session = sessionTotalUsd.toFixed(2);
  return session === runUsd.toFixed(2) ? run : `${run} · Session $${session}`;
}

export function UsdMeter({
  session_usd,
  session_total_usd,
  spend_unknown,
  session_spend_unknown,
  current_pct,
  label = "session:",
}: UsdMeterProps): React.ReactElement {
  const color = current_pct >= 100 ? "red" : current_pct >= 80 ? "yellow" : current_pct >= 50 ? "cyan" : "white";

  const text = formatSpend(label, session_usd, session_total_usd, spend_unknown, session_spend_unknown);

  return React.createElement(
    "text",
    { fg: color, height: 1, wrapMode: "none", flexShrink: 0, "data-testid": "usd-meter", "data-pct": current_pct },
    text,
  );
}
