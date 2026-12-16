import { APICallError } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { describeError } from "./describe-error.js";

const KEY = `sk-proj-${"a".repeat(40)}`;

describe("describeError", () => {
  it("Error → its message", () => {
    expect(describeError(new Error("boom"))).toEqual({ message: "boom" });
  });

  it("AI_APICallError → status plus code/type from the response body, never headers or request body", () => {
    const err = new APICallError({
      message: "You exceeded your current quota",
      url: "https://api.example.invalid/v1/responses",
      requestBodyValues: { input: "SECRET PROMPT TEXT", model: "fixture" },
      statusCode: 429,
      responseHeaders: { authorization: `Bearer ${KEY}`, "x-request-id": "req_1" },
      responseBody: JSON.stringify({
        error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" },
      }),
      isRetryable: false,
    });
    const d = describeError(err);
    expect(d).toEqual({
      message: "You exceeded your current quota",
      code: "insufficient_quota",
      type: "insufficient_quota",
      status: 429,
    });
    const wire = JSON.stringify(d);
    expect(wire).not.toContain("SECRET PROMPT TEXT");
    expect(wire).not.toContain(KEY);
    expect(wire).not.toContain("req_1");
  });

  it("the plain AI SDK stream-error object (council probe '[object Object]')", () => {
    const streamErr = {
      type: "error",
      error: {
        type: "insufficient_quota",
        code: "insufficient_quota",
        message: "You exceeded your current quota, please check your plan and billing details.",
      },
    };
    expect(describeError(streamErr)).toEqual({
      message: "You exceeded your current quota, please check your plan and billing details.",
      code: "insufficient_quota",
      type: "insufficient_quota",
    });
  });

  it("walks a nested cause for code and status, keeping the outer message with the cause's", () => {
    const err = new Error("council call failed", {
      cause: { error: { message: "upstream unavailable", code: 503, status: 503 } },
    });
    expect(describeError(err)).toEqual({
      message: "council call failed (cause: upstream unavailable)",
      code: "503",
      status: 503,
    });
  });

  it("a circular object yields bounded JSON and terminates", () => {
    const o: Record<string, unknown> = { kind: "weird", payload: "x".repeat(2000) };
    o.self = o;
    o.error = o;
    const d = describeError(o);
    expect(d.message.length).toBeLessThanOrEqual(500);
    expect(d.message).toContain("weird");
    expect(d.message).not.toBe("[object Object]");
  });

  it("an object without a message omits headers / keys / request bodies from its JSON", () => {
    const d = describeError({
      headers: { Authorization: `Bearer ${KEY}` },
      apiKey: KEY,
      requestBodyValues: { input: "SECRET PROMPT TEXT" },
      reason: "denied",
    });
    expect(d.message).toContain("denied");
    expect(d.message).not.toContain(KEY);
    expect(d.message).not.toContain("SECRET PROMPT TEXT");
    expect(d.message).not.toContain("Authorization");
  });

  it("redacts key-shaped strings inside messages", () => {
    const d = describeError(new Error(`Incorrect API key provided: ${KEY}`));
    expect(d.message).not.toContain(KEY);
    expect(d.message).toContain("Incorrect API key provided");
  });

  it("string → itself", () => {
    expect(describeError("plain failure")).toEqual({ message: "plain failure" });
  });

  it("a throwing getter does not escape — falls back to the value's tag", () => {
    const hostile = {
      get message(): string {
        throw new Error("getter boom");
      },
    };
    let d: ReturnType<typeof describeError> | undefined;
    expect(() => {
      d = describeError(hostile);
    }).not.toThrow();
    expect(d).toEqual({ message: "[object Object]" });
  });

  it("a Proxy whose get trap throws does not escape", () => {
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("proxy boom");
        },
      },
    );
    let d: ReturnType<typeof describeError> | undefined;
    expect(() => {
      d = describeError(proxy);
    }).not.toThrow();
    expect(typeof d?.message).toBe("string");
    expect(d?.message.length).toBeGreaterThan(0);
  });

  it("redacts a bare Bearer token (no Authorization: prefix)", () => {
    const d = describeError(new Error("upstream said: Bearer abcDEF1234567890xyz rejected"));
    expect(d.message).not.toContain("abcDEF1234567890xyz");
    expect(d.message).toContain("upstream said");
    expect(d.message).toContain("rejected");
  });

  it("undefined / null → a non-empty readable message", () => {
    expect(describeError(undefined)).toEqual({ message: "undefined" });
    expect(describeError(null)).toEqual({ message: "null" });
  });
});
