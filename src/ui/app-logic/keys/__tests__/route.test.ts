import { describe, expect, it, vi } from "vitest";
import { createModalOpenOrder } from "../../../modal-focus.js";
import { keyEvent } from "../../__tests__/fakes.js";
import { type KeyCtx, routeKey } from "../route.js";

/**
 * A KeyCtx where every surface is closed: refs hold their "closed" value, plain values are falsy and
 * every callback is a spy. `over` opens whatever surface a test needs.
 */
function closedCtx(over: Record<string, unknown> = {}): KeyCtx & Record<string, ReturnType<typeof vi.fn>> {
  const refDefaults: Record<string, unknown> = {
    needsKeyQueueRef: [],
    modalOpenOrderRef: createModalOpenOrder(),
    queuedMessagesRef: [],
    councilStatusesRef: [],
    councilMessagesRef: [],
    councilRoundsRef: [],
    inputHistoryRef: [],
    typeaheadRef: { visible: false },
  };
  const cache = new Map<string, unknown>(Object.entries(over));
  return new Proxy({} as KeyCtx & Record<string, ReturnType<typeof vi.fn>>, {
    get(_t, prop: string) {
      if (!cache.has(prop)) {
        if (prop.endsWith("Ref")) cache.set(prop, { current: prop in refDefaults ? refDefaults[prop] : null });
        else if (/^(show|is|pending|active|btw|pointTo|initNew)/.test(prop)) cache.set(prop, null);
        else
          cache.set(
            prop,
            vi.fn(() => false),
          );
      }
      return cache.get(prop);
    },
  });
}

describe("routeKey ownership order", () => {
  it("Escape with an owning modal goes to that modal, not to the interrupt", () => {
    const ctx = closedCtx({ showUpdateModalRef: { current: true } });
    const esc = keyEvent("escape");
    routeKey(esc, ctx);
    expect(ctx.setShowUpdateModal).toHaveBeenCalledWith(false);
    expect(ctx.interruptActiveRun).not.toHaveBeenCalled();
    // ownership marks Escape handled so the separate interrupt listener skips it
    expect(esc.preventDefault).toHaveBeenCalled();
  });

  it("Escape with nothing open reaches the composer's interrupt", () => {
    const ctx = closedCtx();
    routeKey(keyEvent("escape"), ctx);
    expect(ctx.interruptActiveRun).toHaveBeenCalledOnce();
  });

  it("a global combo wins before ownership: Ctrl+B toggles the rail even with a modal open", () => {
    const ctx = closedCtx({ showUpdateModalRef: { current: true } });
    routeKey(keyEvent("b", { ctrl: true }), ctx);
    expect(ctx.setRailVisible).toHaveBeenCalledOnce();
    expect(ctx.setShowUpdateModal).not.toHaveBeenCalled();
  });
});
