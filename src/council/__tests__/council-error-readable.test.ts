/**
 * F2 — council failures must be readable.
 *
 * Council probe 1 (progress.md): leader panel_select / evaluate / plan_debate
 * failed and every council log said "[object Object]": the AI SDK delivers some
 * stream failures as a plain `{ type: "error", error: { type, code, message } }`
 * object, and the council converted / logged it with `String(err)`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, streamText: streamMock };
});

vi.mock("../../storage/index.js", () => ({
  logInteraction: vi.fn(),
  recordUsageEvent: vi.fn(),
}));

import { logInteraction } from "../../storage/index.js";
import type { StreamChunk } from "../../types/index.js";
import { __testCollectStreamText, __testRecordCouncilProviderFailure } from "../llm.js";
import { selectTaskAwarePanel } from "../panel-select.js";
import type { CouncilLLM } from "../types.js";

const QUOTA_MESSAGE = "You exceeded your current quota, please check your plan and billing details.";
const STREAM_ERROR = {
  type: "error",
  error: { type: "insufficient_quota", code: "insufficient_quota", message: QUOTA_MESSAGE },
};

beforeEach(() => {
  vi.mocked(logInteraction).mockReset();
  streamMock.mockReset();
});

describe("council failures are readable", () => {
  it("a plain stream-error part becomes an Error carrying the provider message", async () => {
    streamMock.mockReturnValueOnce({
      fullStream: (async function* () {
        yield { type: "error", error: STREAM_ERROR };
      })(),
    });
    const err = await __testCollectStreamText({ model: {} as never, system: "s", prompt: "p" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(QUOTA_MESSAGE);
    expect((err as Error).message).not.toContain("[object Object]");
  });

  it("recordCouncilProviderFailure persists the readable message for a plain object", () => {
    __testRecordCouncilProviderFailure({
      sessionId: "s1",
      kind: "generate",
      modelId: "m",
      resolvedModelId: undefined,
      providerId: "p",
      durationMs: 1,
      aborted: false,
      err: STREAM_ERROR,
    });
    const data = vi.mocked(logInteraction).mock.calls[0]?.[2]?.data as Record<string, unknown>;
    expect(String(data.message)).toContain("You exceeded your current quota");
    expect(data.code).toBe("insufficient_quota");
  });

  it("panel-select's fallback log names the provider failure", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const llm = { generate: vi.fn().mockRejectedValue(STREAM_ERROR) } as unknown as CouncilLLM;
    const gen = selectTaskAwarePanel({
      topic: "t",
      pool: [
        { model: "a", provider: "x", description: "a" },
        { model: "b", provider: "y", description: "b" },
      ] as never,
      leaderModelId: "a",
      llm,
    });
    let step: IteratorResult<StreamChunk, unknown>;
    do step = await gen.next();
    while (!step.done);
    expect(step.value).toBeNull();
    const line = errSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("[council/panel-select]"));
    expect(line).toContain(QUOTA_MESSAGE);
    expect(line).not.toContain("[object Object]");
    errSpy.mockRestore();
  });
});
