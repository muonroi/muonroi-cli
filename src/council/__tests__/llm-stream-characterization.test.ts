/**
 * Characterization of the stream helpers in llm.ts (stream liveness counters,
 * collectStreamText) ahead of the council split
 * (docs/superpowers/plans/2026-12-19-council-split.md, Task 4). Pins the arms
 * the rest of the suite never takes; current behaviour, not a spec.
 */
import { describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
const stallTimeoutMs = vi.hoisted(() => vi.fn(() => 0));

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, streamText: streamMock };
});
vi.mock("../../utils/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/settings.js")>();
  return { ...actual, getProviderStallTimeoutMs: stallTimeoutMs };
});

import { STALL_ERROR_MESSAGE } from "../../orchestrator/stall-watchdog.js";
import {
  __testCollectStreamText as collectStreamText,
  councilStreamLivenessReader,
  noteCouncilStreamDelta,
} from "../llm.js";

const baseArgs = { model: {} as never, system: "s", prompt: "p" };

describe("noteCouncilStreamDelta", () => {
  it("ignores zero and negative deltas", () => {
    const read = councilStreamLivenessReader();
    noteCouncilStreamDelta(0);
    noteCouncilStreamDelta(-7);
    expect(read().streamedChars).toBe(0);
    noteCouncilStreamDelta(3);
    expect(read().streamedChars).toBe(3);
  });
});

describe("collectStreamText edge parts", () => {
  it("treats text/reasoning deltas without a text field as empty and ignores a tool-error for an unknown call", async () => {
    stallTimeoutMs.mockReturnValue(0);
    streamMock.mockReturnValueOnce({
      fullStream: (async function* () {
        yield { type: "text-delta" };
        yield { type: "reasoning-delta" };
        yield { type: "text-delta", text: "ok" };
        yield { type: "tool-error", toolCallId: "nope", error: new Error("x") };
        yield { type: "finish", finishReason: "stop", usage: { inputTokens: 1 } };
      })(),
    });
    const deltas: number[] = [];
    const onToolResult = vi.fn();
    const r = await collectStreamText({ ...baseArgs, onDelta: (n) => deltas.push(n), onToolResult });
    expect(r.text).toBe("ok");
    expect(r.reasoningText).toBeUndefined();
    expect(r.toolCalls).toEqual([]);
    expect(r.usage).toEqual({ inputTokens: 1 });
    expect(deltas).toEqual([0, 0, 2]);
    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("reports a stall when the watchdog abort ENDS the stream instead of throwing", async () => {
    stallTimeoutMs.mockReturnValue(80);
    streamMock.mockImplementationOnce((args: { abortSignal?: AbortSignal }) => ({
      fullStream: (async function* () {
        yield { type: "text-delta", text: "partial" };
        // Silent until aborted, then end cleanly — the `abort`-part provider shape.
        await new Promise<void>((resolve) => {
          args.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "abort" };
      })(),
    }));
    await expect(collectStreamText({ ...baseArgs })).rejects.toThrow(STALL_ERROR_MESSAGE);
  });
});
