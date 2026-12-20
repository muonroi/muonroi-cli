/**
 * forward-refs.test.ts — the TDZ report for the split of useAppLogic and App (see collectForwardRefs).
 *
 * A custom hook extracted from one of these bodies receives its free bindings as arguments, evaluated at the
 * call. A binding declared LATER in the body would be read in its temporal dead zone there, so a run that
 * reads one cannot move unless the binding moves first. Both bodies must stay free of immediate forward
 * reads (a ReferenceError on every render), and useAppLogic's deferred ones are pinned to the bindings the
 * split leaves in place by decision: the steering effects read the mid-turn queue (queuedMessagesRef,
 * setQueuedMessages) declared further down, and the slash-menu debug tap reads the composer's inputRef.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectForwardRefs } from "./hook-contract-collect.js";

const UAL = fileURLToPath(new URL("../../use-app-logic.tsx", import.meta.url));
const APP = fileURLToPath(new URL("../../app.tsx", import.meta.url));
const DEFERRED_BY_DECISION = new Set(["queuedMessagesRef", "setQueuedMessages", "inputRef"]);

const nameOf = (line: string) => line.split(" -> ")[1]!.split(" ")[0]!;

describe("forward references (TDZ report)", () => {
  it("useAppLogic and App read no binding before its declaration during render", () => {
    const immediate = [...collectForwardRefs(UAL, "useAppLogic"), ...collectForwardRefs(APP, "App")].filter((l) =>
      l.endsWith(" immediate"),
    );
    expect(immediate).toEqual([]);
  });

  it("useAppLogic defers forward reads only to the bindings recorded by decision", () => {
    const deferred = collectForwardRefs(UAL, "useAppLogic").map(nameOf);
    expect(deferred.filter((n) => !DEFERRED_BY_DECISION.has(n))).toEqual([]);
    expect(deferred).toEqual(expect.arrayContaining(["queuedMessagesRef", "setQueuedMessages"]));
  });

  it("classifies render-time and closure reads (self-check of the collector)", () => {
    const dir = mkdtempSync(join(tmpdir(), "fwd-refs-"));
    try {
      const file = join(dir, "probe.tsx");
      writeFileSync(
        file,
        [
          "export function F() {",
          "  const a = b + 1;",
          "  const m = useMemo(() => c, []);",
          "  const f = () => d;",
          "  const g = (b: number) => b;",
          "  const b = 1;",
          "  const c = 2;",
          "  const d = 3;",
          "}",
          "",
        ].join("\n"),
      );
      expect(collectForwardRefs(file, "F")).toEqual([
        "L2 -> b (declared L6) immediate",
        "L3 -> c (declared L7) immediate",
        "L4 -> d (declared L8) deferred",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
