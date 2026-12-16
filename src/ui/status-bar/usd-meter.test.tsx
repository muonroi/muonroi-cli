/**
 * usd-meter.test.tsx -- tests for UsdMeter component.
 */
import { describe, expect, it } from "vitest";
import { formatSpend, UsdMeter } from "./usd-meter.js";

describe("UsdMeter", () => {
  it("renders session USD formatted to 2 decimals (no month)", () => {
    const el = UsdMeter({ session_usd: 3.5, current_pct: 40 }) as any;
    expect(el.props.children).toBe("session: $3.50");
  });

  it("renders white color when current_pct < 50", () => {
    const el = UsdMeter({ session_usd: 0, current_pct: 20 }) as any;
    expect(el.props.fg).toBe("white");
  });

  it("renders cyan color when current_pct >= 50 and < 80", () => {
    const el = UsdMeter({ session_usd: 0, current_pct: 55 }) as any;
    expect(el.props.fg).toBe("cyan");
  });

  it("renders yellow color when current_pct >= 80 and < 100", () => {
    const el = UsdMeter({ session_usd: 0, current_pct: 80 }) as any;
    expect(el.props.fg).toBe("yellow");
  });

  it("renders red color when current_pct >= 100", () => {
    const el = UsdMeter({ session_usd: 0, current_pct: 100 }) as any;
    expect(el.props.fg).toBe("red");
  });

  it("has data-testid usd-meter", () => {
    const el = UsdMeter({ session_usd: 0, current_pct: 0 }) as any;
    expect(el.props["data-testid"]).toBe("usd-meter");
  });

  it("shows the session total beside the run spend", () => {
    const el = UsdMeter({ session_usd: 0.4, session_total_usd: 22.92, current_pct: 0, label: "Run" }) as any;
    expect(el.props.children).toBe("Run $0.40 · Session $22.92");
  });

  it("hides the session part when it equals the run (brand-new session) or is unknown", () => {
    expect(
      (UsdMeter({ session_usd: 0.4, session_total_usd: 0.4, current_pct: 0, label: "Run" }) as any).props.children,
    ).toBe("Run $0.40");
    expect((UsdMeter({ session_usd: 0.4, current_pct: 0, label: "Run" }) as any).props.children).toBe("Run $0.40");
  });
});

describe("formatSpend", () => {
  it("is the exact text the meter renders (status bar width budget)", () => {
    expect(formatSpend("Run", 1.234, 5)).toBe("Run $1.23 · Session $5.00");
    expect(formatSpend("Run", 1.234, 1.2349)).toBe("Run $1.23");
    expect(formatSpend("Run", 1.234, undefined)).toBe("Run $1.23");
  });
});
