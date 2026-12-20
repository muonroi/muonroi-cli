/**
 * One job: build late-bound views of an owner object — one accessor per named field that reads
 * (and, for `rw` fields, writes) the owner at use time, plus closures added as property
 * descriptors — and refuse a field the owner does not have, so a typo or a renamed field fails
 * when the view is built instead of reading `undefined` forever.
 *
 * Why accessors and closures, never a spread or captured values: the Agent's collaborators must
 * see a forked child's session/model, a test's field swap, and `vi.spyOn(agent, …)` on a method,
 * all of which happen after the view is built. A spread evaluates every getter once.
 *
 * The owner's fields are usually `private`, which TypeScript cannot name from outside the class,
 * so field names are typed against the VIEW (`T`) and checked against the owner at runtime
 * (`key in owner`, which also sees prototype accessors). late-bound.test.ts builds every Agent view.
 */

/** The fields of a late-bound view: read-only accessors and read-write accessors. */
export interface LiveFieldKeys<RO extends string, RW extends string> {
  readonly ro?: readonly RO[];
  readonly rw?: readonly RW[];
}

/**
 * A view with an accessor per field, each reading `owner[key]` at use time (`rw` keys also write
 * it). Throws if `owner` has no such key.
 */
export function liveFields<V extends object>(owner: object, keys: LiveFieldKeys<string, string>): V {
  const source = owner as Record<string, unknown>;
  const view = {};
  const define = (key: string, writable: boolean) => {
    if (!(key in owner)) throw new Error(`late-bound view: owner has no field "${key}"`);
    Object.defineProperty(view, key, {
      get: () => source[key],
      ...(writable
        ? {
            set: (value: unknown) => {
              source[key] = value;
            },
          }
        : {}),
      enumerable: true,
      configurable: true,
    });
  };
  for (const key of keys.ro ?? []) define(key, false);
  for (const key of keys.rw ?? []) define(key, true);
  return view as V;
}

/**
 * Extend `base` (a view that already provides `B`) into a late-bound view `T` of `owner`: the
 * listed fields as accessors, everything else in `T` from `members` (closures, so spies on the
 * owner still intercept). Curried so the field-name unions are inferred while `T` and `B` are
 * explicit: `lateBoundOn<Deps, Base>(base)(this, { ro, rw }, members)`. Leaving a member of `T`
 * out, or naming a field `T` does not declare, is a compile error.
 */
export function lateBoundOn<T extends B, B extends object>(base: B) {
  return <RO extends keyof T & string = never, RW extends keyof T & string = never>(
    owner: object,
    keys: LiveFieldKeys<RO, RW>,
    members: Omit<T, keyof B | RO | RW>,
  ): T => {
    Object.defineProperties(base, Object.getOwnPropertyDescriptors(liveFields(owner, keys)));
    return Object.defineProperties(base, Object.getOwnPropertyDescriptors(members)) as T;
  };
}

/** A late-bound view `T` of `owner` built from nothing: `lateBound<Host>()(this, { ro, rw }, members)`. */
export function lateBound<T extends object>() {
  return lateBoundOn<T, object>({});
}
