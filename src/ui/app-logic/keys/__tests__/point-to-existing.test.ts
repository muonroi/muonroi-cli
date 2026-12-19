import { describe, expect, it, vi } from "vitest";
import {
  initialPointToExistingFormState,
  type PointToExistingFormState,
} from "../../../components/point-to-existing-form-card.js";
import { keyEvent, stateCell } from "../../__tests__/fakes.js";
import { handlePointToExistingKey, type PointToExistingKeyCtx } from "../point-to-existing.js";
import { PASS } from "../pass.js";

function setup(form: PointToExistingFormState | null) {
  const cell = stateCell<PointToExistingFormState | null>(form);
  const ctx = () =>
    ({
      agent: {},
      originalIdealPromptRef: { current: null },
      pointToExistingForm: cell.value,
      processMessageRef: { current: vi.fn() },
      sessionId: null,
      setPointToExistingForm: cell.set,
    }) as unknown as PointToExistingKeyCtx;
  return { cell, press: (name: string) => handlePointToExistingKey(keyEvent(name), ctx(), "point-to-existing-form") };
}

describe("point-to-existing form keys", () => {
  it("passes keys on when the form is closed or not the keyboard owner", () => {
    const { press } = setup(null);
    expect(press("a")).toBe(PASS);
    const open = setup(initialPointToExistingFormState());
    const ctx = { pointToExistingForm: open.cell.value, setPointToExistingForm: open.cell.set };
    expect(handlePointToExistingKey(keyEvent("a"), ctx as unknown as PointToExistingKeyCtx, "askcard")).toBe(PASS);
  });

  it("edits the path and rejects an empty one", () => {
    const f = setup(initialPointToExistingFormState());
    f.press("return");
    expect(f.cell.value?.errorMessage).toBe("Path cannot be empty.");
    f.press("x");
    f.press("y");
    f.press("backspace");
    expect(f.cell.value).toMatchObject({ pathInput: "x", errorMessage: null });
  });

  it("Escape closes the input step; any key dismisses done/error; loading swallows keys", () => {
    const a = setup(initialPointToExistingFormState());
    a.press("escape");
    expect(a.cell.value).toBeNull();
    const b = setup({ ...initialPointToExistingFormState(), step: "error" });
    b.press("q");
    expect(b.cell.value).toBeNull();
    const c = setup({ ...initialPointToExistingFormState(), step: "loading" });
    expect(c.press("q")).toBeUndefined();
    expect(c.cell.value?.step).toBe("loading");
  });
});
