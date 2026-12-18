/**
 * retry-guard.ts — refuse writes that would re-type into a child an earlier attempt already used.
 *
 * Harness specs often spawn ONE TUI child in `beforeAll` and type into it inside each test. With the
 * suite's `retry`, a retried test then re-types into the same, already-used child, which can turn a
 * real failure into a pass. `spawnHarness` records the spawn owner and asserts it on every write.
 */
import { getCurrentTest } from "vitest/suite";

export type SpawnOwner = { test: object | undefined; attempt: number };

export const RETRY_GUARD_MESSAGE = "shared harness child cannot be retried: spawn per test or set { retry: 0 }";

type CurrentTestState = { test: object | undefined; retryCount: number };

/** Who is spawning: `undefined` test inside `beforeAll`, else the running test and its attempt index. */
export function captureSpawnOwner(): SpawnOwner {
  const test = getCurrentTest();
  return { test, attempt: test?.result?.retryCount ?? 0 };
}

/** The test running right now and its attempt index (0 on the first attempt). */
export function currentTestState(): CurrentTestState {
  const test = getCurrentTest();
  return { test, retryCount: test?.result?.retryCount ?? 0 };
}

/** Throws on a retry (attempt > 0) unless the child was spawned by that very test attempt. */
export function assertRetrySafe(owner: SpawnOwner, current: CurrentTestState): void {
  if (current.retryCount === 0) return;
  if (owner.test === current.test && owner.attempt === current.retryCount) return;
  throw new Error(RETRY_GUARD_MESSAGE);
}
