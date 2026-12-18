import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { loadUserSettings, saveUserSettings } from "../../../utils/settings.js";

// Hermetic official catalog: one official model whose id equals a custom model's tail, so a
// gateway-prefix rewrite of `kimi/gpt-5.4` to the official `gpt-5.4` is observable.
const catalog = vi.hoisted(() => ({ down: false }));

vi.mock("../../../models/catalog-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../models/catalog-client.js")>();
  return {
    ...actual,
    fetchCatalogDocument: async () => {
      if (catalog.down) throw new Error("catalog offline (test)");
      return {
        models: [
          {
            id: "gpt-5.4",
            name: "gpt-5.4",
            context_window: 400000,
            max_output_tokens: 0,
            input_price_per_million: 1,
            output_price_per_million: 2,
            reasoning: false,
            description: "official",
            tier: "fast",
            provider: "openai",
          },
        ],
      };
    },
  };
});

const { getModelInfo, loadCatalog } = await import("../../../models/registry.js");
const { clearDiscoveredModels, getDiscoveredModels, setDiscoveredModels } = await import("../catalog.js");
const { hasProviderFactory } = await import("../../runtime.js");
const manage = await import("../manage.js");

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
}

const KEY = "sk-custom-test-key-0123456789";

let server: Server;
let origin: string;
let seen: Seen[];
let modelsStatus: number;
let chatStatus: number;
let envDir: string;
let originalProviders: UserSettings["customProviders"];
let originalDefault: string | undefined;

const CHAT_OK = {
  id: "c1",
  object: "chat.completion",
  created: 1,
  model: "kimi-k2",
  choices: [{ index: 0, message: { role: "assistant", content: "p" }, finish_reason: "length" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  envDir = mkdtempSync(join(tmpdir(), "manage-env-"));
  vi.stubEnv("MUONROI_ENV_FILE", join(envDir, ".env"));
  vi.stubEnv("KIMI_API_KEY", "");
  vi.stubEnv("OTHER_API_KEY", "");
  const s = loadUserSettings();
  originalProviders = s.customProviders;
  originalDefault = s.defaultModel;
  saveUserSettings({ customProviders: {} });
  clearDiscoveredModels("kimi");
  seen = [];
  modelsStatus = 200;
  chatStatus = 200;
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/models")) {
        res.statusCode = modelsStatus;
        res.end(JSON.stringify({ data: [{ id: "kimi-k2" }, { id: "kimi-k1" }] }));
        return;
      }
      res.statusCode = chatStatus;
      res.end(chatStatus === 200 ? JSON.stringify(CHAT_OK) : JSON.stringify({ error: { message: "bad key" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  await loadCatalog();
});

afterEach(async () => {
  catalog.down = false;
  saveUserSettings({ customProviders: originalProviders, defaultModel: originalDefault });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(envDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function input(over: Record<string, unknown> = {}) {
  return {
    name: "kimi",
    protocol: "openai-chat" as const,
    baseURL: origin,
    models: "discover" as const,
    apiKey: KEY,
    ...over,
  } as Parameters<typeof manage.addCustomProvider>[0];
}

function envFile(): string {
  try {
    return readFileSync(join(envDir, ".env"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

describe("addCustomProvider", () => {
  it("with a passing probe persists the entry and the env var, and the model resolves without a reload", async () => {
    const cfg = await manage.addCustomProvider(input());
    expect(cfg.apiKeyEnv).toBe("KIMI_API_KEY");
    expect(loadUserSettings().customProviders?.kimi).toEqual({
      protocol: "openai-chat",
      baseURL: origin,
      apiKeyEnv: "KIMI_API_KEY",
      models: "discover",
    });
    expect(envFile()).toContain(`KIMI_API_KEY=${KEY}`);
    expect(process.env.KIMI_API_KEY).toBe(KEY);
    expect(getModelInfo("kimi/kimi-k2")?.provider).toBe("kimi");
    expect(hasProviderFactory("kimi" as never)).toBe(true);
    // The probe: GET /models, then one chat request, both with the key under test.
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /v1/models", "POST /v1/chat/completions"]);
    expect(seen.every((r) => r.headers.authorization === `Bearer ${KEY}`)).toBe(true);
  });

  it("a failing probe saves nothing and returns the reason", async () => {
    chatStatus = 401;
    await expect(manage.addCustomProvider(input())).rejects.toThrow(/probe failed.*401/i);
    expect(loadUserSettings().customProviders?.kimi).toBeUndefined();
    expect(envFile()).not.toContain("KIMI_API_KEY");
    expect(process.env.KIMI_API_KEY ?? "").toBe("");
    expect(getModelInfo("kimi/kimi-k2")).toBeUndefined();
  });

  it("refuses a name whose derived variable is an official key (OPENAI_API_KEY) and never touches it", async () => {
    vi.stubEnv("OPENAI_API_KEY", "official-untouched");
    await expect(manage.addCustomProvider(input({ name: "openai" }))).rejects.toThrow(/built-in provider/);
    expect(process.env.OPENAI_API_KEY).toBe("official-untouched");
    expect(envFile()).toBe("");
    expect(seen).toHaveLength(0);
  });

  it("refuses a derived variable that already belongs to another custom provider", async () => {
    saveUserSettings({
      customProviders: {
        other: { protocol: "openai-chat", baseURL: origin, apiKeyEnv: "KIMI_API_KEY", models: ["x"] },
      },
    });
    await expect(manage.addCustomProvider(input())).rejects.toThrow(/already used by another custom provider/);
    expect(seen).toHaveLength(0);
  });

  it("refuses an existing name, a leading digit and an anthropic baseURL without /v1", async () => {
    await manage.addCustomProvider(input());
    await expect(manage.addCustomProvider(input())).rejects.toThrow(/already exists/);
    await expect(manage.addCustomProvider(input({ name: "9router" }))).rejects.toThrow(/start with a letter/);
    await expect(
      manage.addCustomProvider(
        input({ name: "claudeish", protocol: "anthropic", baseURL: origin.replace(/\/v1$/, "") }),
      ),
    ).rejects.toThrow(/must end with \/v1/);
  });

  it("refuses a key with control characters without echoing it", async () => {
    const bad = "sk-line1\nInjected: header-value-123";
    let message = "";
    try {
      await manage.addCustomProvider(input({ apiKey: bad }));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/control characters/);
    expect(message).not.toContain("Injected");
    expect(message).not.toContain("sk-line1");
    expect(seen).toHaveLength(0);
    expect(envFile()).toBe("");
  });

  it("does not echo the key when the endpoint puts it in its error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "kimi-k2" }] });
      return Response.json({ error: { message: `invalid key ${KEY}` } }, { status: 401 });
    });
    let message = "";
    try {
      await manage.addCustomProvider(input());
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/probe failed/);
    expect(message).not.toContain(KEY);
  });

  it("writes customProviders first, so a later custom defaultModel is not rewritten to an official id", async () => {
    await manage.addCustomProvider(input({ models: ["gpt-5.4"] }));
    saveUserSettings({ defaultModel: "kimi/gpt-5.4" });
    expect(loadUserSettings().defaultModel).toBe("kimi/gpt-5.4");
  });
});

describe("saveUserSettings defaultModel guard", () => {
  it("keeps a custom id written in the same call as its provider entry", () => {
    saveUserSettings({
      customProviders: {
        kimi: { protocol: "openai-chat", baseURL: origin, apiKeyEnv: "KIMI_API_KEY", models: ["gpt-5.4"] },
      },
      defaultModel: "kimi/gpt-5.4",
    });
    expect(loadUserSettings().defaultModel).toBe("kimi/gpt-5.4");
  });

  it("still normalizes an official gateway-prefixed id", () => {
    saveUserSettings({ defaultModel: "somegateway/gpt-5.4" });
    expect(loadUserSettings().defaultModel).toBe("gpt-5.4");
  });
});

describe("probeCustomProvider", () => {
  it("returns the discovered models on success", async () => {
    const r = await manage.probeCustomProvider(
      { name: "kimi", protocol: "openai-chat", baseURL: origin, apiKeyEnv: "KIMI_API_KEY", models: "discover" },
      KEY,
    );
    expect(r).toEqual({ ok: true, models: ["kimi-k2", "kimi-k1"] });
  });

  it("a discover provider needs /models; an explicit list tolerates its absence", async () => {
    modelsStatus = 404;
    const base = { name: "kimi", protocol: "openai-chat" as const, baseURL: origin, apiKeyEnv: "KIMI_API_KEY" };
    const discover = await manage.probeCustomProvider({ ...base, models: "discover" }, KEY);
    expect(discover.ok).toBe(false);
    expect(discover.reason).toMatch(/404/);
    const explicit = await manage.probeCustomProvider({ ...base, models: ["kimi-k2"] }, KEY);
    expect(explicit).toEqual({ ok: true, models: ["kimi-k2"] });
  });
});

describe("removeCustomProvider", () => {
  it("clears the entry, the env var, its rows and its factory", async () => {
    await manage.addCustomProvider(input());
    expect(getDiscoveredModels().get("kimi")).toEqual(["kimi-k2", "kimi-k1"]);
    await manage.removeCustomProvider("kimi");
    expect(loadUserSettings().customProviders?.kimi).toBeUndefined();
    expect(envFile()).not.toContain("KIMI_API_KEY");
    expect(process.env.KIMI_API_KEY).toBeUndefined();
    expect(getDiscoveredModels().has("kimi")).toBe(false);
    expect(getModelInfo("kimi/kimi-k2")).toBeUndefined();
    expect(hasProviderFactory("kimi" as never)).toBe(false);
  });

  it("resets a defaultModel that pointed at the removed provider", async () => {
    await manage.addCustomProvider(input({ models: ["gpt-5.4"] }));
    saveUserSettings({ defaultModel: "kimi/gpt-5.4" });
    await manage.removeCustomProvider("kimi");
    expect(loadUserSettings().defaultModel).toBeUndefined();
  });

  it("never clears an official key even if a hand-edited entry names it", async () => {
    vi.stubEnv("OPENAI_API_KEY", "official-untouched");
    saveUserSettings({
      customProviders: {
        rogue: { protocol: "openai-chat", baseURL: origin, apiKeyEnv: "OPENAI_API_KEY", models: ["x"] },
      },
    });
    await manage.removeCustomProvider("rogue");
    expect(loadUserSettings().customProviders?.rogue).toBeUndefined();
    expect(process.env.OPENAI_API_KEY).toBe("official-untouched");
  });

  it("an offline catalog does not turn a completed add or remove into an error", async () => {
    catalog.down = true;
    await expect(manage.addCustomProvider(input())).resolves.toMatchObject({ name: "kimi" });
    expect(loadUserSettings().customProviders?.kimi).toBeDefined();
    await expect(manage.removeCustomProvider("kimi")).resolves.toBeUndefined();
    expect(loadUserSettings().customProviders?.kimi).toBeUndefined();
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join("\n");
    expect(warns).toMatch(/change to 'kimi' is saved, but the model list could not be refreshed now/);
  });

  it("refuses an unknown name", async () => {
    await expect(manage.removeCustomProvider("nope")).rejects.toThrow(/No custom provider named 'nope'/);
  });
});

describe("describeCustomProviders", () => {
  it("lists name, protocol, url, key variable state and models, never the key", async () => {
    await manage.addCustomProvider(input());
    setDiscoveredModels("kimi", ["kimi-k2"]);
    const text = manage.describeCustomProviders();
    expect(text).toContain("kimi");
    expect(text).toContain("openai-chat");
    expect(text).toContain(origin);
    expect(text).toContain("KIMI_API_KEY (set)");
    expect(text).toContain("kimi-k2");
    expect(text).not.toContain(KEY);
  });

  it("says when none are configured", () => {
    expect(manage.describeCustomProviders()).toMatch(/No custom providers/);
  });
});

describe("discoverThenLoadCatalog", () => {
  it("builds rows for a discover provider (a bare loadCatalog would not)", async () => {
    const { discoverThenLoadCatalog } = await import("../discover.js");
    vi.stubEnv("KIMI_API_KEY", KEY);
    saveUserSettings({
      customProviders: {
        kimi: { protocol: "openai-chat", baseURL: origin, apiKeyEnv: "KIMI_API_KEY", models: "discover" },
      },
    });
    await loadCatalog();
    expect(getModelInfo("kimi/kimi-k2")).toBeUndefined();
    await discoverThenLoadCatalog();
    expect(getModelInfo("kimi/kimi-k2")?.provider).toBe("kimi");
  });
});
