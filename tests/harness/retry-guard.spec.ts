/**
 * retry-guard.spec.ts — a retried test must never re-type into a child that an
 * earlier attempt already used (see retry-guard.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HarnessContext, spawnHarness } from "./helpers";
import { assertRetrySafe } from "./retry-guard";

const MESSAGE = "shared harness child cannot be retried: spawn per test or set { retry: 0 }";

describe("assertRetrySafe", () => {
  const T = {};

  it("allows the first attempt of a child spawned in beforeAll", () => {
    expect(() => assertRetrySafe({ test: undefined, attempt: 0 }, { test: T, retryCount: 0 })).not.toThrow();
  });

  it("refuses a retry of a child spawned in beforeAll", () => {
    expect(() => assertRetrySafe({ test: undefined, attempt: 0 }, { test: T, retryCount: 1 })).toThrow(MESSAGE);
  });

  it("allows a retry of a child spawned by that same attempt", () => {
    expect(() => assertRetrySafe({ test: T, attempt: 1 }, { test: T, retryCount: 1 })).not.toThrow();
  });

  it("refuses a retry of a child spawned by an earlier attempt of the same test", () => {
    expect(() => assertRetrySafe({ test: T, attempt: 0 }, { test: T, retryCount: 1 })).toThrow(MESSAGE);
  });
});

describe("retry guard", { retry: 1 }, () => {
  let ctx: HarnessContext | undefined;

  beforeAll(async () => {
    ctx = await spawnHarness();
  }, 30_000);

  afterAll(() => {
    ctx?.cleanup();
  });

  it("refuses to type into the shared child on a retry", ({ task }) => {
    if (!ctx) throw new Error("harness child was not spawned");
    const driver = ctx.driver;
    if (task.result?.retryCount === 0) {
      // Fail before typing so attempt 0 leaves the child untouched; the retry must then hit the guard.
      throw new Error("deliberate first-attempt failure to force a retry");
    }
    expect(() => driver.type("x")).toThrow(MESSAGE);
  });
});
