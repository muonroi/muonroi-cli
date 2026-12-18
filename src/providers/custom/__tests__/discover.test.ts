import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDiscoveredModels, setDiscoveredModels } from "../catalog.js";
import type { CustomProviderConfig } from "../config.js";
import { discoverAllCustomModels, discoverModels, listModelsWithKey } from "../discover.js";

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
}

let server: http.Server;
let port: number;
let seen: Seen[];
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

function cfg(over: Partial<CustomProviderConfig> = {}): CustomProviderConfig {
  return {
    name: "disc-a",
    protocol: "openai-chat",
    baseURL: `http://127.0.0.1:${port}/proxy/v1`,
    apiKeyEnv: "DISC_TEST_KEY",
    models: "discover",
    ...over,
  };
}

beforeEach(async () => {
  seen = [];
  handler = (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "a" }, { id: "b" }, { id: 7 }, {}] }));
  };
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  vi.stubEnv("DISC_TEST_KEY", "sk-disc-test");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("discoverModels", () => {
  it("requests <baseURL>/models keeping the path prefix and ignores non-string ids", async () => {
    const r = await discoverModels(cfg({ baseURL: `http://127.0.0.1:${port}/proxy/v1/` }));
    expect(r).toEqual({ ok: true, ids: ["a", "b"] });
    expect(seen[0]?.url).toBe("/proxy/v1/models");
  });

  it("sends Bearer for openai protocols", async () => {
    for (const protocol of ["openai-chat", "openai-responses"] as const) {
      seen = [];
      await discoverModels(cfg({ protocol }));
      expect(seen[0]?.headers.authorization).toBe("Bearer sk-disc-test");
      expect(seen[0]?.headers["x-api-key"]).toBeUndefined();
    }
  });

  it("sends x-api-key + anthropic-version for the anthropic protocol", async () => {
    await discoverModels(cfg({ protocol: "anthropic" }));
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-disc-test");
    expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  it("reports the status on 401", async () => {
    handler = (_req, res) => {
      res.statusCode = 401;
      res.end("no");
    };
    const r = await discoverModels(cfg());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("401");
  });

  it("reports a timeout", async () => {
    handler = () => {};
    const r = await discoverModels(cfg(), { timeoutMs: 100 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("timeout");
  });

  it("reports a non-JSON body", async () => {
    handler = (_req, res) => res.end("<html>");
    const r = await discoverModels(cfg());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("not JSON");
  });

  it("refuses a redirect: the key never reaches the redirect target", async () => {
    const other: string[] = [];
    const target = http.createServer((req, res) => {
      other.push(req.url ?? "");
      res.end("{}");
    });
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
    const targetPort = (target.address() as AddressInfo).port;
    handler = (_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", `http://127.0.0.1:${targetPort}/models`);
      res.end();
    };
    try {
      for (const protocol of ["openai-chat", "anthropic"] as const) {
        const r = await discoverModels(cfg({ protocol }));
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toMatch(/redirect/i);
      }
      expect(other).toHaveLength(0);
    } finally {
      target.closeAllConnections();
      await new Promise<void>((r) => target.close(() => r()));
    }
  });

  it("treats a missing key as a failure naming the variable, without a request", async () => {
    vi.stubEnv("DISC_TEST_KEY", "");
    const r = await discoverModels(cfg());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("DISC_TEST_KEY");
    expect(seen).toHaveLength(0);
  });
});

describe("discoverAllCustomModels", () => {
  it("stores ids for successes, warns once per failure naming the provider, and never throws", async () => {
    handler = (req, res) => {
      if (req.url?.startsWith("/bad")) {
        res.statusCode = 500;
        res.end("x");
        return;
      }
      res.end(JSON.stringify({ data: [{ id: "m1" }] }));
    };
    const good = cfg({ name: "disc-good" });
    const bad = cfg({ name: "disc-bad", baseURL: `http://127.0.0.1:${port}/bad` });
    const fixed = cfg({ name: "disc-fixed", models: ["x"] });
    await expect(discoverAllCustomModels([good, bad, fixed])).resolves.toBeUndefined();
    expect(getDiscoveredModels().get("disc-good")).toEqual(["m1"]);
    expect(getDiscoveredModels().has("disc-bad")).toBe(false);
    expect(getDiscoveredModels().has("disc-fixed")).toBe(false);
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("disc-bad");
    expect(warns[0]).toContain("500");
  });
});

describe("discoverAllCustomModels refresh hygiene (Task 6 carries)", () => {
  it("a failed refresh drops the ids of the previous success instead of keeping them silently", async () => {
    setDiscoveredModels("disc-stale", ["old-model"]);
    handler = (_req, res) => {
      res.statusCode = 503;
      res.end("down");
    };
    await discoverAllCustomModels([cfg({ name: "disc-stale" })]);
    expect(getDiscoveredModels().has("disc-stale")).toBe(false);
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warns.join("\n")).toMatch(/disc-stale.*hidden until discovery succeeds/);
  });

  it("passes the logged failure reason through secret redaction", async () => {
    // A gateway that echoes the key in its error body is exactly what a raw console.warn would leak.
    vi.stubEnv("DISC_TEST_KEY", "custom-secret-value-123456");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("upstream said: bad key custom-secret-value-123456 (Bearer abcdefghijklmnopqrstuvwxyz)"),
    );
    await discoverAllCustomModels([cfg({ name: "disc-leak" })]);
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join("\n");
    expect(warns).toContain("disc-leak");
    expect(warns).not.toContain("custom-secret-value-123456");
    expect(warns).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
});

describe("listModelsWithKey", () => {
  it("uses the given key, not the env var (the /provider add probe runs before the key is stored)", async () => {
    vi.stubEnv("DISC_TEST_KEY", "");
    const r = await listModelsWithKey(cfg(), "sk-candidate");
    expect(r).toEqual({ ok: true, ids: ["a", "b"] });
    expect(seen[0]?.headers.authorization).toBe("Bearer sk-candidate");
  });
});
