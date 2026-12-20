// worker-usage-tap.ts — one job: report each provider call's own `finish` usage exactly once,
// at the provider boundary, whatever the AI SDK loop above it does with the call.
//
// Why at the provider stream and not in streamText's callbacks: onFinish only runs from the
// SDK's flush (never for a call the consumer broke off — failing-tool loop, permission refusal,
// cancel) and onStepFinish only on a clean step end, while runToolsTransformation drains the
// provider stream eagerly, so the provider's `finish` part (the billed usage) does pass through
// here even when the step is dropped above. Nothing in this module is worker-specific: the main
// turn (tool-engine-attempt.ts onStepFinish) and the council (src/council/llm-stream.ts) have the
// same gap and could wrap their models with it (docs/cost/METERED-GATE.md).

import type { LanguageModelV3StreamPart, LanguageModelV3Usage, SharedV3ProviderMetadata } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { logger } from "../utils/logger.js";

/** How long a returning call waits for provider streams that are still open (abort ignored). */
export const WORKER_USAGE_SETTLE_MS = 2_000;

export type ProviderCallUsageListener = (
  usage: LanguageModelV3Usage,
  providerMetadata: SharedV3ProviderMetadata | undefined,
) => void;

export interface WorkerUsageTap {
  // biome-ignore lint/suspicious/noExplicitAny: AI SDK model handle is provider-shaped (any) across the codebase
  model: any;
  /**
   * Resolves once every tapped stream reported `finish` or ended, or after `timeoutMs`
   * (warned). Await it before reading the accumulated usage so a call's billed figures are
   * complete when it returns, not after.
   */
  settle(timeoutMs: number): Promise<void>;
}

/**
 * Wrap `model` so `onUsage` runs once per provider stream that sends a `finish` part. A stream
 * that ends (closes, errors, is cancelled) without one logs a warning naming `callId`: that
 * call's cost is unknown — forensics joins it to the pre-call estimate in call_accounting —
 * and nothing is billed for it. Apply OUTSIDE any retry wrapper so only the stream the caller
 * actually consumes is tapped. Returns a NEW model; the input is not mutated.
 */
export function withWorkerUsageTap(
  // biome-ignore lint/suspicious/noExplicitAny: AI SDK model handle is provider-shaped (any) across the codebase
  model: any,
  onUsage: ProviderCallUsageListener,
  ctx: { callId: string; label: string },
): WorkerUsageTap {
  const open = new Set<Promise<void>>();
  if (!model || typeof model !== "object") return { model, settle: async () => undefined };

  const tap = (stream: ReadableStream<LanguageModelV3StreamPart>): ReadableStream<LanguageModelV3StreamPart> => {
    let reported = false;
    let markSettled = () => {};
    const settled = new Promise<void>((resolve) => {
      markSettled = () => {
        open.delete(settled);
        resolve();
      };
    });
    open.add(settled);
    const forwarding = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
      transform: (part, controller) => {
        if (!reported && part?.type === "finish") {
          reported = true;
          try {
            onUsage(part.usage, part.providerMetadata);
          } catch (err) {
            // Accounting must never break the model's output stream.
            logger.error("orchestrator", "Worker provider usage could not be recorded", {
              callId: ctx.callId,
              model: ctx.label,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          markSettled();
        }
        controller.enqueue(part);
      },
    });
    const ended = (err?: unknown) => {
      if (!reported)
        logger.file("warn", "orchestrator", "Worker provider stream ended without a usage report", {
          callId: ctx.callId,
          model: ctx.label,
          ...(err === undefined ? {} : { reason: err instanceof Error ? err.message : String(err) }),
        });
      markSettled();
    };
    // Observe the pipe itself: a source error does not flush a transformer, and readable
    // cancellation does not invoke transformer.cancel in Bun (same as model-gate.ts). No abort
    // signal on the pipe: a provider that finishes after the caller aborted still billed it.
    void stream.pipeTo(forwarding.writable).then(() => ended(), ended);
    return forwarding.readable;
  };

  return {
    model: wrapLanguageModel({
      model,
      middleware: {
        specificationVersion: "v3",
        wrapStream: async ({ doStream }) => {
          const result = await doStream();
          return { ...result, stream: tap(result.stream) };
        },
      },
    }),
    settle: async (timeoutMs) => {
      if (open.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        Promise.all([...open]).then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut)
        logger.file("warn", "orchestrator", "Worker provider stream still open after the call returned", {
          callId: ctx.callId,
          model: ctx.label,
          openStreams: open.size,
          waitedMs: timeoutMs,
        });
    },
  };
}
