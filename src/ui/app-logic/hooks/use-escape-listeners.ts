/**
 * hooks/use-escape-listeners.ts — one job: listen for a raw Escape on the renderer input chain and on
 * stdin, and interrupt the active run (the two listeners keep their order).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect } from "react";
import { parseKeypress, type CliRenderer, type KeyEvent } from "@opentui/core";

export interface EscapeListenersParams {
  interruptActiveRun: (key?: KeyEvent | undefined) => boolean;
  renderer: CliRenderer;
}

export function useEscapeListeners(params: EscapeListenersParams) {
  const { interruptActiveRun, renderer } = params;
  useEffect(() => {
    const onRawInput = (sequence: string) => {
      const parsed = parseKeypress(sequence, { useKittyKeyboard: renderer.useKittyKeyboard });
      if (parsed?.name === "escape" || sequence === "\u001b" || sequence === "\u001b\u001b") {
        return interruptActiveRun();
      }
      return false;
    };

    renderer.prependInputHandler(onRawInput);
    return () => {
      renderer.removeInputHandler(onRawInput);
    };
  }, [interruptActiveRun, renderer]);

  useEffect(() => {
    const onStdinData = (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (data.length === 1 && data[0] === 27) {
        interruptActiveRun();
      }
    };

    renderer.stdin.on("data", onStdinData);
    return () => {
      renderer.stdin.off("data", onStdinData);
    };
  }, [interruptActiveRun, renderer]);
}
