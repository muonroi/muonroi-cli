/**
 * fakes.ts — shared test doubles for app-logic modules (handlers take a ctx of React bindings, so a test
 * supplies plain cells instead of rendering the 9k-line hook).
 */
import type { KeyEvent } from "@opentui/core";
import { type Mock, vi } from "vitest";

/** A React state cell: `set` applies values or updaters like a useState setter; `ref` mirrors a useRef. */
export function stateCell<T>(init: T) {
  const ref = { current: init };
  const set = vi.fn((next: T | ((prev: T) => T)) => {
    ref.current = typeof next === "function" ? (next as (prev: T) => T)(ref.current) : next;
  });
  return {
    ref,
    set,
    get value(): T {
      return ref.current;
    },
  };
}

type Mods = Partial<Pick<KeyEvent, "ctrl" | "meta" | "shift" | "option" | "super" | "sequence">>;

/** A key event with spied preventDefault/stopPropagation. */
export function keyEvent(name: string, mods: Mods = {}) {
  return {
    name,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence: mods.sequence ?? (name.length === 1 ? name : ""),
    ...mods,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as KeyEvent & { preventDefault: ReturnType<typeof vi.fn>; stopPropagation: ReturnType<typeof vi.fn> };
}

/** An async generator yielding `chunks`, for faking an agent's streamed turn. */
export async function* fakeStream<T>(chunks: readonly T[]): AsyncGenerator<T> {
  for (const c of chunks) yield c;
}

/** The spies a fake agent exposes (a handler test asserts on these). */
export interface FakeAgent<T> {
  abort: Mock<() => void>;
  getModel: Mock<() => string>;
  getProviderId: Mock<() => string>;
  getMessages: Mock<() => unknown[]>;
  processMessage: Mock<() => AsyncGenerator<T>>;
  [extra: string]: unknown;
}

/** A vi.fn-backed agent: every method a handler calls is a spy; `processMessage` streams `chunks`. */
export function fakeAgent<T = unknown>(
  chunks: readonly T[] = [],
  overrides: Record<string, unknown> = {},
): FakeAgent<T> {
  return {
    abort: vi.fn(),
    getModel: vi.fn(() => "test-model"),
    getProviderId: vi.fn(() => "test-provider"),
    getMessages: vi.fn(() => []),
    processMessage: vi.fn(() => fakeStream(chunks)),
    ...overrides,
  };
}
