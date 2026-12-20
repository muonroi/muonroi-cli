/**
 * EE traffic must reach the server named in ~/.experience/config.json, not the
 * localhost default, in the two places that skipped the config:
 *  (a) a detached background worker (`--background-task-file`) returns before the
 *      main boot loads the config, and its Orchestrator (persistSession:false) never
 *      runs _initFlow's bootstrap — so the first getDefaultEEClient() cached a
 *      client on localhost:8082 for the whole process;
 *  (b) firePhaseOutcome / recordCouncilOutcome defaulted to localhost:8082 when the
 *      caller passed no baseUrl (council-step-finish passes none).
 *
 * MUONROI_EE_BASE_URL is unset on purpose: it overrides the config URL and is what
 * let the other EE suites miss (a). Every fetch that is not to the stub is refused
 * here, so a regression cannot reach a real local brain either.
 */
import { promises as fs } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bestEffortRemove } from "../__test-stubs__/cleanup";

const FIXTURE_TOKEN = "fixture-ee";

let home: string;
let server: Server;
let stubOrigin: string;
let hits: { path: string; bearer: boolean }[];
let refused: string[];

beforeEach(async () => {
  hits = [];
  refused = [];
  server = createServer((req, res) => {
    hits.push({ path: req.url ?? "", bearer: req.headers.authorization === `Bearer ${FIXTURE_TOKEN}` });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: 0, entries: [], text: "" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stubOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  home = await fs.mkdtemp(path.join(os.tmpdir(), "ee-config-reach-"));
  await fs.mkdir(path.join(home, ".experience"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".experience", "config.json"),
    JSON.stringify({ serverBaseUrl: stubOrigin, serverAuthToken: FIXTURE_TOKEN }),
  );
  vi.stubEnv("MUONROI_EE_BASE_URL", undefined);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MUONROI_CLI_HOME", home);

  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`${stubOrigin}/`)) {
      refused.push(url);
      return Promise.reject(new Error(`ee-config-reach: refused non-stub fetch ${url}`));
    }
    return realFetch(input, init);
  });
  // Fresh module state: the default client and the auth caches are module-level.
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await bestEffortRemove(home, "src/ee/ee-config-reach.test.ts");
});

describe("(a) background worker EE init", () => {
  it("first default-client recall after the worker init reaches the configured server", async () => {
    const { bootstrapBackgroundWorkerEE, getDefaultEEClient } = await import("./intercept.js");
    await bootstrapBackgroundWorkerEE();
    await getDefaultEEClient().recall("stance recall", { timeoutMs: 2000 });
    expect(refused).toEqual([]);
    expect(hits).toEqual([{ path: "/api/recall", bearer: true }]);
  });

  it("replaces a default client cached before the worker init", async () => {
    const { bootstrapBackgroundWorkerEE, getDefaultEEClient } = await import("./intercept.js");
    getDefaultEEClient(); // an early caller caches the localhost default
    await bootstrapBackgroundWorkerEE();
    await getDefaultEEClient().recall("stance recall", { timeoutMs: 2000 });
    expect(refused).toEqual([]);
    expect(hits).toEqual([{ path: "/api/recall", bearer: true }]);
  });
});

describe("(b) phase outcome defaults to the configured server", () => {
  it("firePhaseOutcome with no baseUrl posts to the configured server with its token", async () => {
    const { loadEEAuthToken } = await import("./auth.js");
    const { firePhaseOutcome } = await import("./phase-outcome.js");
    await loadEEAuthToken();
    await firePhaseOutcome({ sessionId: "s", phaseName: "p", outcome: "pass" }, { timeoutMs: 2000 });
    expect(refused).toEqual([]);
    expect(hits).toEqual([{ path: "/api/phase-outcome", bearer: true }]);
  });

  it("recordCouncilOutcome without endpoint options reaches the configured server", async () => {
    const { loadEEAuthToken } = await import("./auth.js");
    const { recordCouncilOutcome } = await import("./phase-outcome.js");
    await loadEEAuthToken();
    recordCouncilOutcome(
      "topic",
      "synthesis",
      { verdict: "pass", confidence: 0.9, reason: "r" },
      {
        sessionId: "s",
      },
    );
    await vi.waitFor(() => expect(hits.length + refused.length).toBeGreaterThan(0), { timeout: 3000 });
    expect(refused).toEqual([]);
    expect(hits).toEqual([{ path: "/api/phase-outcome", bearer: true }]);
  });

  it("an explicit baseUrl still wins and gets no token from another origin", async () => {
    const { loadEEAuthToken } = await import("./auth.js");
    const { firePhaseOutcome } = await import("./phase-outcome.js");
    await loadEEAuthToken();
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
    await firePhaseOutcome(
      { sessionId: "s", phaseName: "p", outcome: "pass" },
      { baseUrl: "http://127.0.0.1:1", fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe("http://127.0.0.1:1/api/phase-outcome");
    expect(new Headers(fetchImpl.mock.calls[0]![1].headers).get("authorization")).toBeNull();
    expect(hits).toEqual([]);
  });
});
