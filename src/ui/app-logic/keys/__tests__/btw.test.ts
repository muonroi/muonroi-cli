import { describe, expect, it, vi } from "vitest";
import type { BtwState } from "../../../components/btw-overlay.js";
import { keyEvent } from "../../__tests__/fakes.js";
import { type BtwKeyCtx, handleBtwKey } from "../btw.js";
import { PASS } from "../pass.js";

function ctx(open: boolean): BtwKeyCtx {
  return { btwState: open ? ({} as BtwState) : null, dismissBtw: vi.fn() };
}

describe("/btw overlay keys", () => {
  it("passes keys on while the overlay is closed", () => {
    expect(handleBtwKey(keyEvent("return"), ctx(false))).toBe(PASS);
  });

  it("Escape and Enter dismiss the overlay", () => {
    for (const name of ["escape", "return"]) {
      const c = ctx(true);
      expect(handleBtwKey(keyEvent(name), c)).toBeUndefined();
      expect(c.dismissBtw).toHaveBeenCalledOnce();
    }
  });

  it("swallows every other key without dismissing", () => {
    const c = ctx(true);
    expect(handleBtwKey(keyEvent("a"), c)).toBeUndefined();
    expect(c.dismissBtw).not.toHaveBeenCalled();
  });
});
