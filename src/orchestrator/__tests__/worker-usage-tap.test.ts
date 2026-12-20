/**
 * withWorkerUsageTap fallbacks: a provider stream the tap cannot pipe must never leave the
 * consumer reading a stream that is never closed (the worker would hang until the stall watchdog,
 * which cannot close it either: the pipe carries no abort signal).
 */
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import { withWorkerUsageTap } from "../worker-usage-tap.js";

function modelReturning(stream: ReadableStream<LanguageModelV3StreamPart>) {
  return {
    specificationVersion: "v3",
    provider: "mock",
    modelId: "mock-model",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("not used");
    },
    doStream: async () => ({ stream }),
  };
}

const textStream = () =>
  new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.close();
    },
  });

/** Reads to the end; rejects on a stream error; `"hang"` if neither happens within 1 s. */
async function readOutcome(stream: ReadableStream<unknown>): Promise<string> {
  const reader = stream.getReader();
  const read = (async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) return "closed";
    }
  })().catch((err: unknown) => `errored:${err instanceof Error ? err.message : String(err)}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hang = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("hang"), 1_000);
  });
  try {
    return await Promise.race([read, hang]);
  } finally {
    clearTimeout(timer);
  }
}

describe("withWorkerUsageTap fallbacks", () => {
  afterEach(() => vi.restoreAllMocks());

  it("errors the consumer's stream when pipeTo rejects without touching the destination", async () => {
    const warnings = vi.spyOn(logger, "file").mockImplementation(() => undefined);
    const source = textStream();
    // A foreign/locked stream implementation: pipeTo rejects at once and never writes, closes
    // or aborts the destination.
    (source as { pipeTo: unknown }).pipeTo = () => Promise.reject(new Error("foreign pipe refused"));
    const onUsage = vi.fn();
    const tap = withWorkerUsageTap(modelReturning(source), onUsage, { callId: "call-1", label: "mock-model" });
    const { stream } = await tap.model.doStream({ prompt: [] });
    expect(await readOutcome(stream)).toBe("errored:foreign pipe refused");
    await tap.settle(1_000);
    expect(onUsage).not.toHaveBeenCalled();
    expect(warnings).toHaveBeenCalledWith(
      "warn",
      "orchestrator",
      "Worker provider stream ended without a usage report",
      expect.objectContaining({ callId: "call-1", reason: "foreign pipe refused" }),
    );
  });

  it("returns a stream it cannot pipe (already locked) untouched, logged with the callId", async () => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const source = textStream();
    const holder = source.getReader(); // locked: pipeTo would reject
    const tap = withWorkerUsageTap(modelReturning(source), vi.fn(), { callId: "call-2", label: "mock-model" });
    const { stream } = await tap.model.doStream({ prompt: [] });
    expect(stream).toBe(source);
    await tap.settle(1_000);
    expect(errors).toHaveBeenCalledWith(
      "orchestrator",
      "Worker usage tap could not pipe the provider stream",
      expect.objectContaining({ callId: "call-2" }),
    );
    holder.releaseLock();
  });

  it("emits no-usage warnings from settle(), after the caller's own logs; later ends warn at once", async () => {
    const warnings: string[] = [];
    vi.spyOn(logger, "file").mockImplementation((_level, _ns, msg, ctx) => {
      warnings.push(`${msg}:${(ctx as { reason?: string } | undefined)?.reason ?? ""}`);
    });
    let release: (() => void) | undefined;
    const calls = [
      textStream(),
      new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          release = () => controller.error(new Error("late cut"));
        },
      }),
    ];
    const model = { ...modelReturning(calls[0] as ReadableStream<LanguageModelV3StreamPart>) };
    model.doStream = async () => ({ stream: calls.shift() as ReadableStream<LanguageModelV3StreamPart> });
    const tap = withWorkerUsageTap(model, vi.fn(), { callId: "call-3", label: "mock-model" });
    const first = await tap.model.doStream({ prompt: [] });
    expect(await readOutcome(first.stream)).toBe("closed");
    const second = await tap.model.doStream({ prompt: [] });
    // The first stream has ended (no finish), but nothing is logged until the caller settles.
    expect(warnings).toEqual([]);
    await tap.settle(50); // the second stream is still open: bounded wait, then flush
    expect(warnings).toEqual([
      "Worker provider stream ended without a usage report:",
      "Worker provider stream still open after the call returned:",
    ]);
    release?.();
    expect(await readOutcome(second.stream)).toBe("errored:late cut");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warnings.at(-1)).toBe("Worker provider stream ended without a usage report:late cut");
  });
});
