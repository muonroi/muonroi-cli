/**
 * Test-suite isolation: strip ambient secrets from process.env and refuse any
 * network egress that is not loopback / unix socket / named pipe.
 *
 * Loaded by the vitest setup file and by the `bun test` preload, so it must not
 * use vitest-only APIs: the current test name is injected via `currentTest`.
 * Bun's fetch does not go through node:net, hence the separate fetch wrapper. Bun's
 * node:http / node:https client uses neither net.Socket.prototype.connect nor fetch
 * (measured on Bun 1.3.13: http.request to 203.0.113.1:80 was not blocked), so under
 * Bun http(s).request/get are wrapped as well. On Node they already reach net.connect.
 *
 * `MUONROI_TEST_ALLOW_NET=1` disables both the scrub and the block.
 */
import http from "node:http";
import https from "node:https";
import * as net from "node:net";

export type BlockedEgress = { host: string; port: string; test: string; stack: string };

// Case-insensitive: Windows env lookup is, so `foo_api_key` is readable as FOO_API_KEY.
const SECRET_NAME = /_(API_KEY|TOKEN|SECRET)$/i;
const CATALOG_KEY = "MUONROI_CATALOG_API_KEY";
const CATALOG_URL = "MUONROI_CATALOG_URL";
const BLOCK_PREFIX = "[test-isolation] blocked egress to";
const HANDLE_KEY = Symbol.for("muonroi.test-isolation.egress-guard");

function logFailure(operation: string, err: unknown): void {
  console.error(`[test-isolation] ${operation} failed: ${err instanceof Error ? err.message : String(err)}`);
}

function allowNet(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MUONROI_TEST_ALLOW_NET === "1";
}

/**
 * localhost, 127.0.0.0/8, ::1 and ::ffff:127.x.x.x (brackets tolerated). WHATWG URL
 * canonicalizes the mapped form to hex (`[::ffff:7f00:1]`), so that is accepted too.
 */
export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "localhost" || h === "::1") return true;
  if (h.startsWith("::ffff:")) h = h.slice("::ffff:".length);
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h);
}

function catalogUrlIsLoopback(env: NodeJS.ProcessEnv): boolean {
  const raw = env[CATALOG_URL];
  if (!raw) return false;
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch (err) {
    logFailure(`parse ${CATALOG_URL}`, err);
    return false;
  }
}

/** Deletes secret-named vars in place; returns the deleted NAMES (never values). */
export function scrubAmbientSecrets(env: NodeJS.ProcessEnv): string[] {
  if (allowNet(env)) return [];
  const keepCatalog = catalogUrlIsLoopback(env);
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    if (!SECRET_NAME.test(name)) continue;
    if (name === CATALOG_KEY && keepCatalog) continue;
    delete env[name];
    removed.push(name);
  }
  return removed;
}

type Target = { host?: string; port?: string; path?: string };

/** Mirrors the argument forms of net.Socket.prototype.connect. */
function connectTarget(args: unknown[]): Target {
  const a0 = args[0];
  if (Array.isArray(a0)) return connectTarget(a0);
  if (a0 && typeof a0 === "object") {
    const o = a0 as { host?: unknown; port?: unknown; path?: unknown };
    return {
      host: typeof o.host === "string" ? o.host : undefined,
      port: o.port === undefined || o.port === null ? undefined : String(o.port),
      path: typeof o.path === "string" ? o.path : undefined,
    };
  }
  if (typeof a0 === "string" && Number.isNaN(Number(a0))) return { path: a0 };
  return { port: a0 === undefined ? undefined : String(a0), host: typeof args[1] === "string" ? args[1] : undefined };
}

function trimmedStack(): string {
  const lines = (new Error().stack ?? "").split("\n").slice(1);
  return lines
    .filter((l) => !l.includes("node:internal"))
    .slice(0, 8)
    .join("\n");
}

function fetchTarget(input: unknown, init: unknown): Target | undefined {
  if ((init as { unix?: unknown } | undefined)?.unix) return undefined;
  let raw: string | undefined;
  if (typeof input === "string") raw = input;
  else if (input instanceof URL) raw = input.href;
  else if (input && typeof (input as { url?: unknown }).url === "string") raw = (input as { url: string }).url;
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    const port = u.port || (u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80");
    return { host: u.hostname, port };
  } catch (err) {
    // Relative / invalid URL: not an egress target; let the real fetch report it.
    logFailure("resolve fetch url", err);
    return undefined;
  }
}

/** Mirrors the argument forms of http.request(url?, options?, cb?). */
function httpTarget(args: unknown[], defaultPort: string): Target {
  let host: string | undefined;
  let port: string | undefined;
  let socketPath: string | undefined;
  const absorbUrl = (u: URL) => {
    host = u.hostname;
    port = u.port || undefined;
  };
  const absorbOptions = (o: Record<string, unknown>) => {
    if (typeof o.socketPath === "string") socketPath = o.socketPath;
    if (typeof o.hostname === "string") host = o.hostname;
    else if (typeof o.host === "string") host = o.host;
    if (o.port !== undefined && o.port !== null) port = String(o.port);
  };
  const a0 = args[0];
  if (typeof a0 === "string") {
    try {
      absorbUrl(new URL(a0));
    } catch (err) {
      logFailure("parse http.request url", err);
    }
  } else if (a0 instanceof URL) absorbUrl(a0);
  else if (a0 && typeof a0 === "object") absorbOptions(a0 as Record<string, unknown>);
  const a1 = args[1];
  if (a1 && typeof a1 === "object" && typeof a1 !== "function") absorbOptions(a1 as Record<string, unknown>);
  // Node defaults the host to "localhost" when none is given.
  return { host: socketPath ? undefined : (host ?? "localhost"), port: port ?? defaultPort, path: socketPath };
}

/**
 * Wraps http/https request+get with the loopback check. Used under Bun, whose http client
 * bypasses net.Socket.prototype.connect. Throws synchronously with the block prefix.
 * Returns a restore function (tests use it to undo the wrapping).
 */
export function installHttpGuard(record: (host: string, port: string) => Error): () => void {
  const restores: Array<() => void> = [];
  for (const [mod, defaultPort] of [
    [http, "80"],
    [https, "443"],
  ] as const) {
    for (const name of ["request", "get"] as const) {
      const orig = mod[name] as (...a: unknown[]) => unknown;
      (mod as unknown as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
        const t = httpTarget(args, defaultPort);
        if (!t.path && t.host && !isLoopbackHost(t.host)) throw record(t.host, t.port ?? "?");
        return orig.apply(this, args);
      };
      restores.push(() => {
        (mod as unknown as Record<string, unknown>)[name] = orig;
      });
    }
  }
  return () => {
    for (const r of restores) r();
  };
}

/**
 * Bun snapshots a builtin's named exports when it is first imported, so mutating
 * `http.request` is invisible to `import * as http` / `import { request }` (measured on
 * Bun 1.3.13). Re-register node:http / node:https through bun:test's mock.module with the
 * (already wrapped) objects so every import form resolves to the guarded functions.
 * No-op outside Bun, and when the guard is disabled.
 */
export async function exposeHttpGuardToEsmImports(): Promise<void> {
  if (allowNet() || typeof (globalThis as { Bun?: unknown }).Bun === "undefined") return;
  try {
    const specifier = "bun:test"; // variable: keep Vite/vitest from trying to resolve it
    const { mock } = (await import(/* @vite-ignore */ specifier)) as {
      mock: { module(name: string, factory: () => Record<string, unknown>): void };
    };
    for (const [name, mod] of [
      ["node:http", http],
      ["node:https", https],
    ] as const) {
      mock.module(name, () => ({ ...(mod as unknown as Record<string, unknown>), default: mod }));
    }
  } catch (err) {
    logFailure("re-export guarded node:http/https to ESM imports", err);
  }
}

export function installEgressGuard(opts: { currentTest: () => string }): { takeBlocked(): BlockedEgress[] } {
  if (allowNet()) return { takeBlocked: () => [] };
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[HANDLE_KEY] as { takeBlocked(): BlockedEgress[] } | undefined;
  if (existing) return existing;

  const blocked: BlockedEgress[] = [];
  const record = (host: string, port: string): Error => {
    let test = "(unknown test)";
    try {
      test = opts.currentTest();
    } catch (err) {
      logFailure("read current test name", err);
    }
    blocked.push({ host, port, test, stack: trimmedStack() });
    return new Error(`${BLOCK_PREFIX} ${host}:${port}`);
  };

  const origConnect = net.Socket.prototype.connect;
  (net.Socket.prototype as { connect: unknown }).connect = function (this: net.Socket, ...args: unknown[]) {
    const t = connectTarget(args);
    if (!t.path && t.host && !isLoopbackHost(t.host)) {
      const err = record(t.host, t.port ?? "?");
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  };

  const origFetch = globalThis.fetch;
  const guardedFetch = function (this: unknown, input: unknown, init?: unknown): Promise<Response> {
    const t = fetchTarget(input, init);
    if (t?.host && !isLoopbackHost(t.host)) {
      return Promise.reject(record(t.host, t.port ?? "?"));
    }
    return (origFetch as (...a: unknown[]) => Promise<Response>).call(this, input, init);
  };
  globalThis.fetch = guardedFetch as unknown as typeof fetch;

  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") installHttpGuard(record);

  const handle = {
    takeBlocked(): BlockedEgress[] {
      return blocked.splice(0, blocked.length);
    },
  };
  g[HANDLE_KEY] = handle;
  return handle;
}
