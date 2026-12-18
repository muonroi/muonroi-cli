/**
 * The isolation module keeps ambient API keys and the real network out of the
 * test suites. These tests call it directly on copies / fresh state, so they do
 * not depend on the global setup file having installed it. Every test that
 * triggers a block drains `takeBlocked()` itself: the global afterEach fails a
 * test whose blocked list is non-empty.
 */
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import * as net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installEgressGuard, installHttpGuard, isLoopbackHost, scrubAmbientSecrets } from "../test-isolation";

const PREFIX = "[test-isolation] blocked egress to";

describe("scrubAmbientSecrets", () => {
  it("deletes secret-named vars, keeps lookalikes, returns names only", () => {
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: "x", GH_TOKEN: "y", MAX_MCP_OUTPUT_TOKENS: "9", PATH: "p" };
    const removed = scrubAmbientSecrets(env);
    expect(removed.sort()).toEqual(["GH_TOKEN", "OPENAI_API_KEY"]);
    expect(env.MAX_MCP_OUTPUT_TOKENS).toBe("9");
    expect(env.PATH).toBe("p");
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it("matches secret names case-insensitively (Windows env lookup is), still sparing token-count lookalikes", () => {
    const env: NodeJS.ProcessEnv = {
      review_probe_api_key: "x",
      Gh_Token: "y",
      app_secret: "z",
      max_mcp_output_tokens: "9",
      MAX_MCP_OUTPUT_TOKENS: "9",
    };
    expect(scrubAmbientSecrets(env).sort()).toEqual(["Gh_Token", "app_secret", "review_probe_api_key"]);
    expect(env.review_probe_api_key).toBeUndefined();
    expect(env.max_mcp_output_tokens).toBe("9");
    expect(env.MAX_MCP_OUTPUT_TOKENS).toBe("9");
  });

  it("keeps the catalog key only while the catalog URL is loopback", () => {
    const local: NodeJS.ProcessEnv = {
      MUONROI_CATALOG_API_KEY: "fixture",
      MUONROI_CATALOG_URL: "http://127.0.0.1:5/api/v1/models",
    };
    expect(scrubAmbientSecrets(local)).toEqual([]);
    expect(local.MUONROI_CATALOG_API_KEY).toBe("fixture");

    const remote: NodeJS.ProcessEnv = {
      MUONROI_CATALOG_API_KEY: "fixture",
      MUONROI_CATALOG_URL: "https://catalog.example.com",
    };
    expect(scrubAmbientSecrets(remote)).toEqual(["MUONROI_CATALOG_API_KEY"]);
    expect(remote.MUONROI_CATALOG_API_KEY).toBeUndefined();
  });

  it("deletes the catalog key when the URL is missing or unparseable", () => {
    const noUrl: NodeJS.ProcessEnv = { MUONROI_CATALOG_API_KEY: "fixture" };
    expect(scrubAmbientSecrets(noUrl)).toEqual(["MUONROI_CATALOG_API_KEY"]);
    const bad: NodeJS.ProcessEnv = { MUONROI_CATALOG_API_KEY: "fixture", MUONROI_CATALOG_URL: "not a url" };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(scrubAmbientSecrets(bad)).toEqual(["MUONROI_CATALOG_API_KEY"]);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("[test-isolation]"));
    err.mockRestore();
  });

  it("is a no-op under MUONROI_TEST_ALLOW_NET=1", () => {
    const env: NodeJS.ProcessEnv = { MUONROI_TEST_ALLOW_NET: "1", OPENAI_API_KEY: "x" };
    expect(scrubAmbientSecrets(env)).toEqual([]);
    expect(env.OPENAI_API_KEY).toBe("x");
  });
});

describe("isLoopbackHost", () => {
  it.each(["localhost", "127.0.0.1", "127.9.9.9", "::1", "[::1]", "::ffff:127.0.0.1"])("%s is loopback", (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it("accepts the hex-mapped form that URL.hostname yields for ::ffff:127.x.x.x", () => {
    const hostname = new URL("http://[::ffff:127.0.0.1]:80/").hostname;
    expect(hostname).toBe("[::ffff:7f00:1]");
    expect(isLoopbackHost(hostname)).toBe(true);
    expect(isLoopbackHost(new URL("http://[::ffff:127.9.9.9]/").hostname)).toBe(true);
    expect(isLoopbackHost(new URL("http://[::ffff:10.0.0.1]/").hostname)).toBe(false);
    expect(isLoopbackHost("::ffff:80ff:1")).toBe(false);
  });

  it("keeps the catalog key when the catalog URL is the mapped-loopback form", () => {
    const env: NodeJS.ProcessEnv = {
      MUONROI_CATALOG_API_KEY: "fixture",
      MUONROI_CATALOG_URL: "http://[::ffff:127.0.0.1]:5/api/v1/models",
    };
    expect(scrubAmbientSecrets(env)).toEqual([]);
    expect(env.MUONROI_CATALOG_API_KEY).toBe("fixture");
  });

  it.each(["203.0.113.1", "api.example.com", "128.0.0.1", "::ffff:10.0.0.1", ""])("%s is not loopback", (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});

describe("installEgressGuard", () => {
  const guard = installEgressGuard({ currentTest: () => expect.getState().currentTestName ?? "(no test)" });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is idempotent: a second install returns the same handle", () => {
    expect(installEgressGuard({ currentTest: () => "other" })).toBe(guard);
  });

  it("blocks a non-loopback net.connect with an error event and records it once", async () => {
    guard.takeBlocked();
    const err = await new Promise<Error>((resolve, reject) => {
      const s = net.connect({ host: "203.0.113.1", port: 443 });
      s.once("error", resolve);
      s.once("connect", () => reject(new Error("connected")));
    });
    expect(err.message.startsWith(`${PREFIX} 203.0.113.1:443`)).toBe(true);
    const blocked = guard.takeBlocked();
    expect(blocked).toHaveLength(1);
    expect(blocked[0].host).toBe("203.0.113.1");
    expect(blocked[0].port).toBe("443");
    expect(blocked[0].test.length).toBeGreaterThan(0);
    expect(blocked[0].stack).not.toContain("node:internal");
    expect(guard.takeBlocked()).toEqual([]);
  });

  it("blocks the (port, host) argument form too", async () => {
    guard.takeBlocked();
    const err = await new Promise<Error>((resolve) => {
      net.connect(8443, "198.51.100.7").once("error", resolve);
    });
    expect(err.message.startsWith(`${PREFIX} 198.51.100.7:8443`)).toBe(true);
    expect(guard.takeBlocked()).toHaveLength(1);
  });

  it("rejects fetch to a non-loopback host", async () => {
    guard.takeBlocked();
    await expect(fetch("https://api.example.invalid/x")).rejects.toThrow(`${PREFIX} api.example.invalid:443`);
    const blocked = guard.takeBlocked();
    expect(blocked).toHaveLength(1);
    expect(blocked[0].host).toBe("api.example.invalid");
  });

  it("resolves the fetch host from URL and Request inputs", async () => {
    guard.takeBlocked();
    await expect(fetch(new URL("http://203.0.113.9:8080/p"))).rejects.toThrow(`${PREFIX} 203.0.113.9:8080`);
    await expect(fetch(new Request("https://req.example.invalid/q"))).rejects.toThrow(
      `${PREFIX} req.example.invalid:443`,
    );
    expect(guard.takeBlocked()).toHaveLength(2);
  });

  it("lets loopback through for raw sockets", async () => {
    guard.takeBlocked();
    const server = net.createServer((c) => c.end("pong"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const data = await new Promise<string>((resolve, reject) => {
        const s = net.connect({ host: "127.0.0.1", port });
        let buf = "";
        s.on("data", (d) => {
          buf += d;
        });
        s.on("end", () => resolve(buf));
        s.on("error", reject);
      });
      expect(data).toBe("pong");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(guard.takeBlocked()).toEqual([]);
  });

  it("lets loopback through for fetch", async () => {
    guard.takeBlocked();
    const server = http.createServer((_req, res) => res.end("hello"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://localhost:${port}`);
      expect(await res.text()).toBe("hello");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(guard.takeBlocked()).toEqual([]);
  });

  it("does not block fetch to the mapped-loopback form (URL hostname is hex)", async () => {
    guard.takeBlocked();
    // Reachability is irrelevant here (the server may not listen on a mapped address); only the guard verdict is.
    await fetch("http://[::ffff:127.0.0.1]:1/x", { signal: AbortSignal.timeout(500) }).catch((e: Error) => e);
    expect(guard.takeBlocked()).toEqual([]);
  });

  it("records nothing when a test spies fetch (the spy replaces the wrapper)", async () => {
    guard.takeBlocked();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const res = await fetch("https://api.example.invalid");
    expect(await res.text()).toBe("ok");
    expect(guard.takeBlocked()).toEqual([]);
  });
});

describe("installHttpGuard (the Bun path, forced on Node)", () => {
  it("throws the block prefix synchronously for non-loopback http/https request and get", () => {
    const seen: string[] = [];
    const restore = installHttpGuard((host, port) => {
      seen.push(`${host}:${port}`);
      return new Error(`${PREFIX} ${host}:${port}`);
    });
    try {
      expect(() => http.request({ host: "203.0.113.1", port: 80 })).toThrow(`${PREFIX} 203.0.113.1:80`);
      expect(() => http.get("http://198.51.100.7:8080/x")).toThrow(`${PREFIX} 198.51.100.7:8080`);
      expect(() => https.request({ hostname: "api.example.invalid" })).toThrow(`${PREFIX} api.example.invalid:443`);
      expect(() => https.get(new URL("https://u.example.invalid/p"), {})).toThrow(`${PREFIX} u.example.invalid:443`);
      expect(seen).toEqual(["203.0.113.1:80", "198.51.100.7:8080", "api.example.invalid:443", "u.example.invalid:443"]);
    } finally {
      restore();
    }
  });

  it("lets loopback hosts and unix sockets through to the real client", async () => {
    const seen: string[] = [];
    const restore = installHttpGuard((host, port) => {
      seen.push(`${host}:${port}`);
      return new Error("unexpected block");
    });
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get({ host: "localhost", port }, (res) => {
            let buf = "";
            res.on("data", (d) => {
              buf += d;
            });
            res.on("end", () => resolve(buf));
          })
          .on("error", reject);
      });
      expect(body).toBe("ok");
      const req = http.request({ socketPath: "/nonexistent.sock" });
      req.on("error", () => {});
      req.destroy();
      expect(seen).toEqual([]);
    } finally {
      restore();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("restore() puts the original functions back", () => {
    const before = http.request;
    const restore = installHttpGuard((h, p) => new Error(`${h}:${p}`));
    expect(http.request).not.toBe(before);
    restore();
    expect(http.request).toBe(before);
  });
});
