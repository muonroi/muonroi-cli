/**
 * Test-suite isolation: strip ambient secrets from process.env and refuse any
 * network egress that is not loopback / unix socket / named pipe.
 *
 * Loaded by the vitest setup file and by the `bun test` preload, so it must not
 * use vitest-only APIs: the current test name is injected via `currentTest`.
 * Bun's fetch does not go through node:net, hence the separate fetch wrapper.
 *
 * `MUONROI_TEST_ALLOW_NET=1` disables both the scrub and the block.
 */
import * as net from "node:net";

export type BlockedEgress = { host: string; port: string; test: string; stack: string };

const SECRET_NAME = /_(API_KEY|TOKEN|SECRET)$/;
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

  const handle = {
    takeBlocked(): BlockedEgress[] {
      return blocked.splice(0, blocked.length);
    },
  };
  g[HANDLE_KEY] = handle;
  return handle;
}
