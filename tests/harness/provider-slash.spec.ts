/**
 * /provider add|list in the live TUI against a loopback OpenAI-compatible endpoint.
 *
 * Pins: the key is collected by the /providers picker's existing hidden prompt (not a slash argument),
 * the endpoint is probed with it (GET /models, then one chat request) before anything is saved, the new
 * provider's model is visible on its picker chip without a restart, /provider list renders it, and the
 * key never appears in the rendered screen or the semantic tree once the prompt has closed.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup.js";
import { spawnHarness } from "./helpers.js";

// Joined so it is neither an `sk-` shape the redactor would mask on screen (the leak check must see it)
// nor a literal the pre-commit secret scanner flags.
const KEY = ["synthetic", "custom", "provider", "key", "4242"].join("-");

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await delay(25);
  }
}

let server: Server;
let origin: string;
let seen: Array<{ method: string; url: string; auth: string }>;

beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization ?? "") });
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/models")) {
        res.end(JSON.stringify({ data: [{ id: "mock-chat" }] }));
        return;
      }
      res.end(
        JSON.stringify({
          id: "c1",
          object: "chat.completion",
          created: 1,
          model: "mock-chat",
          choices: [{ index: 0, message: { role: "assistant", content: "p" }, finish_reason: "length" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

// retry: 0 — the test drives one spawned child through a stateful add flow (it writes settings and the
// env-store); a retry would re-type into a child an earlier attempt already used.
describe("/provider slash command", { retry: 0 }, () => {
  it("adds a custom provider through the hidden key prompt, shows its model, and lists it", async () => {
    const home = mkdtempSync(join(tmpdir(), "muonroi-provider-slash-"));
    const envFile = join(home, ".env");
    const settingsFile = join(home, ".muonroi-cli", "user-settings.json");
    const ctx = await spawnHarness({
      cwd: home,
      env: {
        NODE_ENV: "test",
        MUONROI_ENV_FILE: envFile,
        MUONROI_CLI_HOME: join(home, ".muonroi-cli"),
        MUONROI_AUTH_DIR: join(home, "auth"),
        MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
      },
    });
    ctx.proc.stdout?.resume();
    const { driver } = ctx;
    const submit = async (text: string) => {
      driver.type(text);
      await until(() => driver.query("id=composer")?.value === text, `composer to hold "${text}"`);
      driver.press("Enter");
    };
    try {
      await driver.wait_for({ selector: "id=composer", timeoutMs: 30_000 });
      await driver.wait_for({ event: "input-ready", timeoutMs: 30_000 });

      await submit(`/provider add mockp openai-chat ${origin} --models mock-chat`);
      await driver.wait_for({ selector: "id=provider-key-input", timeoutMs: 15_000 });
      // Nothing is probed or stored before the key is entered.
      expect(seen).toHaveLength(0);
      expect(existsSync(envFile)).toBe(false);

      driver.type(KEY);
      await until(() => driver.query("id=provider-key-input")?.value === KEY, "the key to reach the prompt");
      driver.press("Enter");

      await until(() => driver.query("id=provider-key-prompt") === null, "the key prompt to close");
      await until(
        () => (driver.query("id=provider-chip-mockp")?.value ?? "").includes("mock-chat"),
        "the mockp chip to show its model",
      );
      expect(driver.query("id=provider-chip-mockp")?.disabled).not.toBe(true);

      expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /v1/models", "POST /v1/chat/completions"]);
      expect(seen.every((r) => r.auth === `Bearer ${KEY}`)).toBe(true);
      expect(readFileSync(envFile, "utf8")).toContain(`MOCKP_API_KEY=${KEY}`);
      const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
      expect(settings.customProviders?.mockp).toEqual({
        protocol: "openai-chat",
        baseURL: origin,
        apiKeyEnv: "MOCKP_API_KEY",
        models: ["mock-chat"],
      });

      driver.press("Escape");
      await until(() => driver.query("id=model-picker") === null, "the picker to close");
      await submit("/provider list");
      await until(
        () => driver.queryAll("role=listitem").some((n) => (n.name ?? "").includes("Custom providers: mockp")),
        "/provider list output in the transcript",
      );
      await until(() => driver.render_visual().includes("MOCKP_API_KEY (set)"), "the list body on screen");

      // The key was typed only into the masked prompt: it is nowhere on screen or in the semantic tree.
      expect(driver.render_visual()).not.toContain(KEY);
      expect(JSON.stringify(driver.snapshot())).not.toContain(KEY);
    } finally {
      ctx.proc.kill();
      ctx.cleanup();
      bestEffortRemoveSync(home);
    }
  }, 120_000);
});
