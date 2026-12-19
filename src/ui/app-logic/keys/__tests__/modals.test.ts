import { describe, expect, it, vi } from "vitest";
import { keyEvent } from "../../__tests__/fakes.js";
import { handleApiKeyModalKey, handleUpdateModalKey, type ModalKeyCtx } from "../modals.js";
import { PASS } from "../pass.js";

function ctx(open: boolean) {
  return {
    showUpdateModalRef: { current: open },
    setShowUpdateModal: vi.fn(),
    runUpdateFromUi: vi.fn(),
    showApiKeyModalRef: { current: open },
    closeApiKeyModal: vi.fn(),
    submitApiKey: vi.fn(),
  } as unknown as ModalKeyCtx & Record<string, ReturnType<typeof vi.fn>>;
}

describe("/update modal keys", () => {
  it("passes keys on while closed or not the keyboard owner", () => {
    expect(handleUpdateModalKey(keyEvent("return"), ctx(false), "update-modal")).toBe(PASS);
    expect(handleUpdateModalKey(keyEvent("return"), ctx(true), "askcard")).toBe(PASS);
  });

  it("Enter runs the update, Escape closes, other keys are swallowed", () => {
    const c = ctx(true);
    handleUpdateModalKey(keyEvent("return"), c, "update-modal");
    expect(c.runUpdateFromUi).toHaveBeenCalledOnce();
    handleUpdateModalKey(keyEvent("escape"), c, "update-modal");
    expect(c.setShowUpdateModal).toHaveBeenCalledWith(false);
    expect(handleUpdateModalKey(keyEvent("x"), c, "update-modal")).toBeUndefined();
    expect(c.runUpdateFromUi).toHaveBeenCalledOnce();
  });
});

describe("API-key modal keys", () => {
  it("Enter submits and Escape closes", () => {
    const c = ctx(true);
    handleApiKeyModalKey(keyEvent("return"), c, "api-key-modal");
    expect(c.submitApiKey).toHaveBeenCalledOnce();
    handleApiKeyModalKey(keyEvent("escape"), c, "api-key-modal");
    expect(c.closeApiKeyModal).toHaveBeenCalledOnce();
  });
});
