import { describe, expect, it, vi } from "vitest";
import { type InitNewFormState, initialInitNewFormState } from "../../../components/init-new-form-card.js";
import { keyEvent, stateCell } from "../../__tests__/fakes.js";
import { handleInitNewFormKey } from "../init-new.js";
import { PASS } from "../pass.js";

function setup(form: InitNewFormState | null = initialInitNewFormState()) {
  const cell = stateCell<InitNewFormState | null>(form);
  const ctx = { runScaffoldAttempt: vi.fn(async () => {}), setInitNewForm: cell.set };
  return {
    cell,
    ctx,
    press: (k: ReturnType<typeof keyEvent>) => handleInitNewFormKey(k, ctx, cell.value, "init-new-form"),
  };
}

describe("init-new form keys", () => {
  it("passes the key on when the form is closed or does not own the keyboard", () => {
    const { ctx } = setup();
    expect(handleInitNewFormKey(keyEvent("a"), ctx, null, null)).toBe(PASS);
    expect(handleInitNewFormKey(keyEvent("a"), ctx, initialInitNewFormState(), "askcard")).toBe(PASS);
  });

  it("types the name, rejects an empty or path-like name, then advances to the FE-stack step", () => {
    const f = setup();
    expect(f.press(keyEvent("return"))).toBeUndefined();
    expect(f.cell.value?.nameError).toBe("Project name cannot be empty.");
    for (const ch of "a/b") f.press(keyEvent(ch));
    f.press(keyEvent("return"));
    expect(f.cell.value?.nameError).toBe("Name cannot contain path separators.");
    f.press(keyEvent("backspace"));
    f.press(keyEvent("backspace"));
    f.press(keyEvent("return"));
    expect(f.cell.value).toMatchObject({ nameInput: "a", step: "fe-stack", nameError: null });
  });

  it("Escape closes the form on the name step and steps back from the FE-stack step", () => {
    const f = setup({ ...initialInitNewFormState(), step: "fe-stack" });
    f.press(keyEvent("escape"));
    expect(f.cell.value?.step).toBe("name");
    f.press(keyEvent("escape"));
    expect(f.cell.value).toBeNull();
  });

  it("owns every key while open, even ones it ignores", () => {
    const f = setup();
    expect(f.press(keyEvent("f1"))).toBeUndefined();
    expect(f.ctx.runScaffoldAttempt).not.toHaveBeenCalled();
  });
});
