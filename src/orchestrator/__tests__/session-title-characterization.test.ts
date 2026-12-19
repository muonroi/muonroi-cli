/**
 * session-title-characterization.test.ts — pins the CURRENT behaviour of the
 * session-title generator (`genTitle`, reached through `__testGenTitle`) and its
 * private `sanitizeTitle` before they move out of orchestrator.ts (P1 split,
 * Task 2). Coverage at 5672902d left these paths unexercised: the 60-char cap
 * (then trim) in sanitizeTitle, the 1500-char prompt snippet, both arms of the
 * `maxOutputTokens` and `providerOptions` spreads, the `text ?? ""` arm, the
 * empty-title log, the catch log and the fallback return. Each test asserts the
 * exact call arguments, return shape and log line, so a move that changes any of
 * it fails.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../providers/streamed-generate.js", () => ({
  generateTextStreamed: vi.fn(),
}));

vi.mock("../../providers/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../providers/runtime.js")>();
  return { ...actual, resolveModelRuntime: vi.fn() };
});

import { resolveModelRuntime } from "../../providers/runtime.js";
import { generateTextStreamed } from "../../providers/streamed-generate.js";
import { __testGenTitle as genTitle } from "../orchestrator.js";

/** Verbatim copy of TITLE_SYSTEM_PROMPT — the system prompt is part of the behaviour. */
const TITLE_SYSTEM_PROMPT = `You are a session-naming assistant. Given the first message a user sent to an AI coding assistant, produce a short session title.

Rules:
- 5-7 words that capture the essence of the request (the goal, not the phrasing).
- Same language as the user's message (English request → English title, Vietnamese → Vietnamese, etc.).
- Title Case for languages that use it; natural casing otherwise.
- No surrounding quotes, no trailing punctuation, no emoji, no markdown.
- Output ONLY the title text — nothing else.`;

const MODEL = { id: "title-model-handle" };

/**
 * A runtime with no `modelInfo`: `shouldDropParam` then reads `unsupportedParams`
 * alone, `minimalReasoningProviderOptions` returns `providerOptions` as-is, and
 * `resolveTemperatureParam` keeps the desired 0.3 — so each spread is driven only
 * by the fields set here.
 */
function useRuntime(opts: { unsupportedParams?: string[]; providerOptions?: Record<string, unknown> }) {
  vi.mocked(resolveModelRuntime).mockReturnValue({
    model: MODEL,
    unsupportedParams: opts.unsupportedParams,
    providerOptions: opts.providerOptions,
  } as unknown as ReturnType<typeof resolveModelRuntime>);
}

function generateArgs(): Record<string, unknown> {
  expect(vi.mocked(generateTextStreamed)).toHaveBeenCalledTimes(1);
  return vi.mocked(generateTextStreamed).mock.calls[0][0] as unknown as Record<string, unknown>;
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  vi.mocked(generateTextStreamed).mockReset();
  vi.mocked(resolveModelRuntime).mockReset();
});

describe("genTitle — success paths", () => {
  it("caps the prompt snippet at 1500 chars, drops maxOutputTokens, forwards providerOptions, caps the title at 60 then trims", async () => {
    const providerOptions = { someProvider: { reasoningEffort: "low" } };
    useRuntime({ unsupportedParams: ["maxOutputTokens"], providerOptions });
    vi.mocked(generateTextStreamed).mockResolvedValue({
      text: '  "Refactor the orchestrators module into four smaller focused helper modules today"  \nsecond line',
      usage: { totalTokens: 42 },
    } as never);
    const message = `${"x".repeat(1499)}yzTAIL`;

    const result = await genTitle(message, "title-model", "sess-1");

    // Char 60 of the de-quoted line is a space: slice(0, 60) keeps it and the
    // trailing trim() removes it, so the title is 59 chars.
    expect(result).toStrictEqual({
      title: "Refactor the orchestrators module into four smaller focused",
      modelId: "title-model",
      usage: { totalTokens: 42 },
    });
    expect(result.title).toHaveLength(59);
    expect(vi.mocked(resolveModelRuntime)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolveModelRuntime)).toHaveBeenCalledWith("title-model", {
      stage: "title",
      cacheSessionId: "sess-1",
    });
    expect(generateArgs()).toStrictEqual({
      model: MODEL,
      system: TITLE_SYSTEM_PROMPT,
      prompt: `User's first message:\n\n${"x".repeat(1499)}y…\n\nTitle:`,
      temperature: 0.3,
      providerOptions,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("keeps a short message whole, sends maxOutputTokens 64 and no providerOptions key, strips quotes/whitespace/trailing punctuation", async () => {
    useRuntime({});
    vi.mocked(generateTextStreamed).mockResolvedValue({ text: "“Fix   the\tlogin  bug?!…”" } as never);

    const result = await genTitle("fix the login bug", "m");

    // `usage` is carried through as-is, even when the provider reported none.
    expect(result).toStrictEqual({ title: "Fix the login bug", modelId: "m", usage: undefined });
    expect(vi.mocked(resolveModelRuntime)).toHaveBeenCalledWith("m", { stage: "title", cacheSessionId: undefined });
    expect(generateArgs()).toStrictEqual({
      model: MODEL,
      system: TITLE_SYSTEM_PROMPT,
      prompt: "User's first message:\n\nfix the login bug\n\nTitle:",
      temperature: 0.3,
      maxOutputTokens: 64,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("does not cap a message of exactly 1500 chars", async () => {
    useRuntime({});
    vi.mocked(generateTextStreamed).mockResolvedValue({ text: "Exact Length Title" } as never);
    const message = "z".repeat(1500);

    await genTitle(message, "m");

    expect(generateArgs().prompt).toBe(`User's first message:\n\n${message}\n\nTitle:`);
  });
});

describe("genTitle — fallback paths", () => {
  const LONG = "please refactor the orchestrator so that each helper lives in its own module file";

  it("null text: logs the empty-text line and falls back to the truncated first message (no usage key)", async () => {
    useRuntime({});
    vi.mocked(generateTextStreamed).mockResolvedValue({ text: null, usage: { totalTokens: 9 } } as never);

    const result = await genTitle(`  ${LONG}  `, "m");

    expect(result).toStrictEqual({ title: LONG.slice(0, 60).trim(), modelId: "m" });
    expect(result.title).toBe("please refactor the orchestrator so that each helper lives i");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "[orchestrator/genTitle] title generation returned empty text (model=m); using fallback",
    );
  });

  it("text that sanitizes to nothing takes the same empty-text fallback", async () => {
    useRuntime({});
    vi.mocked(generateTextStreamed).mockResolvedValue({ text: "“”…" } as never);

    const result = await genTitle("short ask", "m2");

    expect(result).toStrictEqual({ title: "short ask", modelId: "m2" });
    expect(errorSpy).toHaveBeenCalledWith(
      "[orchestrator/genTitle] title generation returned empty text (model=m2); using fallback",
    );
  });

  it("a thrown Error is logged with its message; a JSON first message falls back to an empty title", async () => {
    useRuntime({});
    vi.mocked(generateTextStreamed).mockRejectedValue(new Error("HTTP 400 max_output_tokens"));

    const result = await genTitle('{ "op": "resume" }', "m");

    expect(result).toStrictEqual({ title: "", modelId: "m" });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "[orchestrator/genTitle] title generation failed (model=m): HTTP 400 max_output_tokens; using fallback",
    );
  });

  it("a non-Error rejection logs `undefined` as the message", async () => {
    useRuntime({});
    vi.mocked(generateTextStreamed).mockRejectedValue("socket closed");

    const result = await genTitle("rename the session", "m");

    expect(result).toStrictEqual({ title: "rename the session", modelId: "m" });
    expect(errorSpy).toHaveBeenCalledWith(
      "[orchestrator/genTitle] title generation failed (model=m): undefined; using fallback",
    );
  });

  it("a throw from runtime resolution is caught the same way, before any model call", async () => {
    vi.mocked(resolveModelRuntime).mockImplementation(() => {
      throw new Error("no provider for model");
    });

    const result = await genTitle("resolve fails here", "m");

    expect(result).toStrictEqual({ title: "resolve fails here", modelId: "m" });
    expect(vi.mocked(generateTextStreamed)).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "[orchestrator/genTitle] title generation failed (model=m): no provider for model; using fallback",
    );
  });
});
