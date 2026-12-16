/**
 * src/utils/describe-error.ts
 *
 * One readable, secret-safe description of any thrown / rejected value.
 *
 * The AI SDK delivers some stream failures as plain objects
 * (`{ type: "error", error: { type, code, message } }`), so the usual
 * `err instanceof Error ? err.message : String(err)` logged "[object Object]"
 * for every failed council leader call (council probe 1, 2026-12-16).
 *
 * Reads only message / code / type / status fields, an APICallError's parsed
 * `responseBody` and the `error` / `cause` chain (depth ≤ 5). Never reads
 * headers or request bodies; the result is passed through the log redactor.
 */

import { logger } from "./logger.js";
import { redactor } from "./redactor.js";

export interface DescribedError {
  message: string;
  code?: string;
  type?: string;
  status?: number;
}

const MAX_DEPTH = 5;
const MAX_CHARS = 500;
/** Keys that may hold credentials or prompt content — never serialized. */
const UNSAFE_KEY =
  /^(headers|responseHeaders|requestHeaders|authorization|cookie|api[-_]?key|x-api-key|token|accessToken|refreshToken|requestBodyValues|requestBody|body|prompt|messages|input)$/i;

type Fields = { message?: string; code?: string; type?: string; status?: number };

/** A bare `Bearer <token>` — the shared redactor only matches it after `Authorization:`. */
const BARE_BEARER = /\bBearer\s+(?!\*\*\*REDACTED)\S+/gi;

function bounded(text: string): string {
  const safe = redactor.redact(text).replace(BARE_BEARER, "Bearer ***REDACTED***");
  return safe.length > MAX_CHARS ? `${safe.slice(0, MAX_CHARS - 1)}…` : safe;
}

function str(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599 ? v : undefined;
}

/** The fields one link of the chain carries directly. */
function ownFields(node: Record<string, unknown>): Fields {
  const type = str(node.type) ?? (node instanceof Error && node.name !== "Error" ? node.name : undefined);
  return {
    message: str(node.message) ?? (typeof node.error === "string" ? str(node.error) : undefined),
    code: str(node.code),
    // A wrapper's literal "error" type says nothing about the failure.
    type: type === "error" ? undefined : type,
    status: num(node.statusCode) ?? num(node.status),
  };
}

/** Parsed APICallError-style `responseBody`, when it is JSON. */
function parsedBody(node: Record<string, unknown>): Record<string, unknown> | undefined {
  const body = node.responseBody;
  if (typeof body !== "string" || !body.trim().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch (err) {
    // A truncated / non-JSON body still leaves the outer message usable.
    logger.debug("orchestrator", "[describe-error] responseBody is not JSON", { error: (err as Error).message });
    return undefined;
  }
}

/** Outermost first: the value, then each `error` / `cause` / parsed `responseBody`. */
function chain(root: object): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  let frontier: unknown[] = [root];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
    const next: unknown[] = [];
    for (const item of frontier) {
      if (!item || typeof item !== "object" || seen.has(item)) continue;
      seen.add(item);
      const node = item as Record<string, unknown>;
      out.push(node);
      next.push(parsedBody(node), node.error, node.cause);
    }
    frontier = next;
  }
  return out;
}

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (key, v) => {
        if (key && UNSAFE_KEY.test(key)) return undefined;
        if (v && typeof v === "object") {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return typeof v === "bigint" ? String(v) : v;
      }) ?? String(value)
    );
  } catch (err) {
    logger.debug("orchestrator", "[describe-error] error value is not serializable", { error: (err as Error).message });
    return Object.prototype.toString.call(value);
  }
}

/** `.message` of an internal failure, read without letting it throw again. */
function internalMessage(e: unknown): string {
  try {
    return e instanceof Error ? e.message : typeof e;
  } catch (_readErr) {
    // The thrown value itself traps reads; log that fact without touching it.
    logger.debug("orchestrator", "[describe-error] internal failure value is unreadable");
    return "unreadable";
  }
}

/** Last-resort description: never reads a property a hostile value could trap. */
function tagOf(err: unknown): string {
  try {
    return Object.prototype.toString.call(err);
  } catch (tagErr) {
    // A Proxy can trap Symbol.toStringTag too.
    logger.debug("orchestrator", "[describe-error] value tag unreadable", { error: internalMessage(tagErr) });
    return "[unreadable error value]";
  }
}

/**
 * Never throws: a throwing getter or Proxy trap on the failure value must not
 * escape a failure logger (recordCouncilProviderFailure calls this first).
 */
export function describeError(err: unknown): DescribedError {
  try {
    return describeUnsafe(err);
  } catch (internal) {
    logger.debug("orchestrator", "[describe-error] describing a failure value threw", {
      error: internalMessage(internal),
    });
    return { message: tagOf(err) };
  }
}

function describeUnsafe(err: unknown): DescribedError {
  if (err === null || err === undefined) return { message: String(err) };
  if (typeof err !== "object") return { message: bounded(String(err)) };

  const links = chain(err).map(ownFields);
  // Message: the outermost one (what was thrown), plus the innermost when it adds detail.
  const messages = links.map((l) => l.message).filter((m): m is string => !!m);
  const outer = messages[0];
  const inner = messages[messages.length - 1];
  const message =
    outer === undefined
      ? safeJson(err)
      : inner && inner !== outer && !outer.includes(inner)
        ? `${outer} (cause: ${inner})`
        : outer;
  // code / type / status: the innermost (most specific) value wins.
  const innermost = <K extends "code" | "type" | "status">(k: K) =>
    links.reduceRight<Fields[K]>((found, l) => found ?? l[k], undefined);

  const out: DescribedError = { message: bounded(message) };
  const code = innermost("code");
  const type = innermost("type");
  const status = innermost("status");
  if (code !== undefined) out.code = bounded(code);
  if (type !== undefined) out.type = bounded(type);
  if (status !== undefined) out.status = status;
  return out;
}
