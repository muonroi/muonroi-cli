/**
 * Bun-only: node:http / node:https bypass net.Socket.prototype.connect and fetch under Bun,
 * so the setup wraps them (installHttpGuard) and re-registers the module through
 * mock.module so namespace and named imports see the wrapper too. Runs via
 * `bun run test:bun`; skipped on Node, where the same traffic hits the net.connect guard.
 */
import * as httpNs from "node:http";
import httpDefault, { get as namedGet, request as namedRequest } from "node:http";
import * as httpsNs from "node:https";
import { describe, expect, it } from "vitest";
import { installEgressGuard } from "../test-isolation";

declare const Bun: unknown;
const PREFIX = "[test-isolation] blocked egress to";
const onBun = typeof Bun !== "undefined";

describe.skipIf(!onBun)("http(s) egress guard under Bun", () => {
  // Idempotent: returns the handle the preload installed (and shares its blocked list).
  const guard = installEgressGuard({ currentTest: () => "bun-http-guard" });

  it.each([
    ["default import request", () => httpDefault.request({ host: "203.0.113.1", port: 80 })],
    ["namespace import request", () => httpNs.request({ host: "203.0.113.1", port: 80 })],
    ["named import request", () => namedRequest({ host: "203.0.113.1", port: 80 })],
    ["named import get", () => namedGet("http://203.0.113.1:80/x")],
    ["https namespace request", () => httpsNs.request({ host: "203.0.113.1", port: 443 })],
  ])("blocks %s to a non-loopback host", (_name, call) => {
    guard.takeBlocked();
    expect(call).toThrow(PREFIX);
    expect(guard.takeBlocked().length).toBe(1);
  });
});
