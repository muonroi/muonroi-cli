/**
 * pass.ts — one job: define the value a key handler returns when it did NOT own the key.
 *
 * A handler that handled the key returns `undefined` (a bare `return;` inside a moved branch keeps meaning
 * "handled, stop routing"); falling off the end returns PASS so the router tries the next handler.
 */
export const PASS = Symbol("key-pass");
