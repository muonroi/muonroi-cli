/**
 * Characterization of the traced-call helpers in llm.ts (tracedGenerate,
 * tracedGenerateWithFallback, summarizeCandidateFailures, tracedAsync) ahead of
 * the council split (docs/superpowers/plans/2026-12-19-council-split.md, Task 3).
 * Pins the arms the rest of the suite never takes; current behaviour, not a spec.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../storage/index.js", () => ({
  logInteraction: vi.fn(),
  recordUsageEvent: vi.fn(),
}));

vi.mock("../../utils/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  appendDiagnostic: vi.fn(),
}));

import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import {
  type CouncilCandidateFailure,
  summarizeCandidateFailures,
  tracedAsync,
  tracedGenerate,
  tracedGenerateWithFallback,
} from "../llm.js";
import type { CouncilLLM } from "../types.js";

const mockLoggerError = logger.error as unknown as ReturnType<typeof vi.fn>;

async function drain<T>(gen: AsyncGenerator<StreamChunk, T, unknown>): Promise<{ chunks: StreamChunk[]; result: T }> {
  const chunks: StreamChunk[] = [];
  let r: IteratorResult<StreamChunk, T>;
  do {
    r = await gen.next();
    if (!r.done) chunks.push(r.value);
  } while (!r.done);
  return { chunks, result: r.value };
}

const states = (chunks: StreamChunk[]) =>
  chunks.map((c) => (c as { councilStatus?: { state?: string } }).councilStatus?.state);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeLlm(generateImpl: (modelId: string) => Promise<string>): CouncilLLM {
  return {
    generate: async (modelId: string) => generateImpl(modelId),
    debate: async () => ({ text: "", toolCalls: [] }),
    research: async () => "",
  };
}

const runtimeKey = "__muonroiAgentRuntime";
let savedRuntime: unknown;

beforeEach(() => {
  mockLoggerError.mockReset();
  savedRuntime = (globalThis as Record<string, unknown>)[runtimeKey];
});

afterEach(() => {
  if (savedRuntime === undefined) delete (globalThis as Record<string, unknown>)[runtimeKey];
  else (globalThis as Record<string, unknown>)[runtimeKey] = savedRuntime;
  vi.restoreAllMocks();
});

describe("tracedGenerate heartbeat", () => {
  it("yields a tick with phase/label/role while a slow generate is still running", async () => {
    const llm = makeLlm(async () => {
      await sleep(60);
      return "answer";
    });
    const { chunks, result } = await drain(
      tracedGenerate(llm, {
        phase: "synthesis",
        label: "Slow call",
        role: "leader",
        modelId: "m1",
        system: "s",
        prompt: "p",
        tickIntervalMs: 5,
      }),
    );
    expect(result).toBe("answer");
    const s = states(chunks);
    expect(s[0]).toBe("start");
    expect(s.at(-1)).toBe("done");
    const tick = chunks.find((c) => (c as { councilStatus?: { state?: string } }).councilStatus?.state === "tick") as
      | { councilStatus: Record<string, unknown> }
      | undefined;
    expect(tick?.councilStatus).toMatchObject({ phase: "synthesis", label: "Slow call", role: "leader" });
    expect(typeof tick?.councilStatus.elapsedMs).toBe("number");
  });
});

describe("tracedAsync", () => {
  it("with tickIntervalMs 0 awaits the work without any tick and returns its value", async () => {
    const { chunks, result } = await drain(
      tracedAsync(
        async () => {
          await sleep(20);
          return 42;
        },
        { phase: "exchange", label: "No ticks", tickIntervalMs: 0 },
      ),
    );
    expect(result).toBe(42);
    expect(states(chunks)).toEqual(["start", "done"]);
  });

  it("logs a throwing liveness reader and still emits the tick without liveness fields", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { chunks, result } = await drain(
      tracedAsync(
        async () => {
          await sleep(60);
          return "ok";
        },
        {
          phase: "exchange",
          label: "Liveness throws",
          tickIntervalMs: 5,
          liveness: () => {
            throw new Error("reader boom");
          },
        },
      ),
    );
    expect(result).toBe("ok");
    const tick = chunks.find((c) => (c as { councilStatus?: { state?: string } }).councilStatus?.state === "tick") as
      | { councilStatus: Record<string, unknown> }
      | undefined;
    expect(tick).toBeDefined();
    expect(tick?.councilStatus).not.toHaveProperty("streamedChars");
    expect(consoleError).toHaveBeenCalledWith("[council/llm] tracedAsync liveness read failed: reader boom", {
      phase: "exchange",
      label: "Liveness throws",
    });
  });

  it("reports a non-Error rejection by its String() form and rethrows it", async () => {
    const gen = tracedAsync(
      async () => {
        throw "plain string failure";
      },
      { phase: "exchange", label: "String throw", tickIntervalMs: 0 },
    );
    const chunks: StreamChunk[] = [];
    let thrown: unknown;
    try {
      for (;;) {
        const r = await gen.next();
        if (r.done) break;
        chunks.push(r.value);
      }
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBe("plain string failure");
    const errChunk = chunks.find((c) => (c as { councilStatus?: { state?: string } }).councilStatus?.state === "error");
    expect((errChunk as { councilStatus: { errorMessage?: string } }).councilStatus.errorMessage).toBe(
      "plain string failure",
    );
  });
});

/** Drain a traced generator that is expected to throw; returns what it yielded and what it threw. */
async function drainRejected(gen: AsyncGenerator<StreamChunk, unknown, unknown>) {
  const chunks: StreamChunk[] = [];
  let threw = false;
  let thrown: unknown = "<not thrown>";
  try {
    for (;;) {
      const r = await gen.next();
      if (r.done) break;
      chunks.push(r.value);
    }
  } catch (err) {
    threw = true;
    thrown = err;
  }
  return { chunks, threw, thrown };
}

const errorMessageOf = (chunks: StreamChunk[]) =>
  (
    chunks.find((c) => (c as { councilStatus?: { state?: string } }).councilStatus?.state === "error") as
      | { councilStatus: { errorMessage?: string } }
      | undefined
  )?.councilStatus.errorMessage;

describe("falsy rejection reasons are failures, not success", () => {
  for (const reason of [undefined, 0] as const) {
    it(`tracedAsync reports error and rethrows on Promise.reject(${String(reason)})`, async () => {
      const { chunks, threw, thrown } = await drainRejected(
        tracedAsync(() => Promise.reject(reason), { phase: "exchange", label: "Falsy reject", tickIntervalMs: 0 }),
      );
      expect(threw).toBe(true);
      expect(thrown).toBe(reason);
      expect(states(chunks)).toEqual(["start", "error"]);
      expect(errorMessageOf(chunks)).toBe(String(reason));
    });

    it(`tracedGenerate reports error and rethrows on Promise.reject(${String(reason)})`, async () => {
      const llm = makeLlm(() => Promise.reject(reason));
      const { chunks, threw, thrown } = await drainRejected(
        tracedGenerate(llm, {
          phase: "synthesis",
          label: "Falsy reject",
          modelId: "m1",
          system: "s",
          prompt: "p",
          tickIntervalMs: 0,
        }),
      );
      expect(threw).toBe(true);
      expect(thrown).toBe(reason);
      expect(states(chunks)).toEqual(["start", "error"]);
      expect(errorMessageOf(chunks)).toBe(String(reason));
    });
  }
});

describe("tracedGenerateWithFallback guards", () => {
  const BASE = { phase: "synthesis" as const, system: "sys", prompt: "p", tickIntervalMs: 0 };

  it("logs and survives a throwing model-fallback emitter", async () => {
    (globalThis as Record<string, unknown>)[runtimeKey] = {
      emitEvent: () => {
        throw new Error("emit boom");
      },
    };
    const llm = makeLlm(async (m) => (m === "m-b" ? "second answer" : ""));
    const { result } = await drain(tracedGenerateWithFallback(llm, { ...BASE, label: "L", models: ["m-a", "m-b"] }));
    expect(result).toBe("second answer");
    expect(mockLoggerError).toHaveBeenCalledWith(
      "orchestrator",
      "[council.generateWithFallback] model-fallback telemetry failed",
      { modelId: "m-a", message: "emit boom" },
    );
  });

  it("logs and survives a throwing onCandidateFailure callback, still trying the next model", async () => {
    const llm = makeLlm(async (m) => {
      if (m === "m-a") throw new Error("first fails");
      return "recovered";
    });
    const { result } = await drain(
      tracedGenerateWithFallback(llm, {
        ...BASE,
        label: "L",
        models: ["m-a", "m-b"],
        onCandidateFailure: () => {
          throw "callback boom";
        },
      }),
    );
    expect(result).toBe("recovered");
    expect(mockLoggerError).toHaveBeenCalledWith(
      "orchestrator",
      "[council.generateWithFallback] onCandidateFailure callback threw",
      { modelId: "m-a", message: "callback boom" },
    );
  });

  it("returns null with no failure record for an empty model list", async () => {
    const failures: CouncilCandidateFailure[] = [];
    const llm = makeLlm(async () => "never");
    const { result, chunks } = await drain(
      tracedGenerateWithFallback(llm, {
        ...BASE,
        label: "L",
        models: ["", ""],
        onCandidateFailure: (f) => failures.push(f),
      }),
    );
    expect(result).toBeNull();
    expect(chunks).toEqual([]);
    expect(failures).toEqual([]);
  });
});

describe("summarizeCandidateFailures", () => {
  const base = { toModel: null, attempt: 1, totalCandidates: 1, elapsedMs: 0 } as const;

  it("says so when nothing was attempted (only an exhausted record, or none)", () => {
    expect(summarizeCandidateFailures([])).toBe("no candidates were attempted");
    expect(
      summarizeCandidateFailures([
        { ...base, fromModel: "m", reason: "error", exhausted: true },
      ] as CouncilCandidateFailure[]),
    ).toBe("no candidates were attempted");
  });

  it("omits the HTTP prefix without a status, falls back to 'unknown error', and caps at 160 chars", () => {
    const long = "x".repeat(200);
    expect(
      summarizeCandidateFailures([
        { ...base, fromModel: "a", reason: "error" },
        { ...base, fromModel: "b", reason: "error", statusCode: 429, errorMessage: long },
        { ...base, fromModel: "c", reason: "blocked" },
        { ...base, fromModel: "d", reason: "empty-completion" },
      ] as CouncilCandidateFailure[]),
    ).toBe(
      `a: unknown error; b: HTTP 429 ${"x".repeat(160)}; c: skipped (blocked earlier this session); d: empty completion`,
    );
  });
});
