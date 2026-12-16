import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../utils/logger.js";
import { fetchCatalogDocument } from "./catalog-client.js";
import { DEFAULT_CATALOG_URL } from "./catalog-endpoint.js";
import { getModelIds, isLoading, loadCatalog, SWITCH_PROVIDER_ORDER } from "./registry.js";

const endpoint = "https://example.invalid/catalog";
const credential = "test-catalog-credential";
const document = {
  version: "1",
  updated_at: "2026-12-16",
  models: [
    {
      id: "example-id",
      name: "Example",
      provider: "example",
      tier: "fast",
      context_window: 128000,
      max_output_tokens: 8000,
      input_price_per_million: 1,
      output_price_per_million: 2,
      reasoning: false,
      description: "Test model",
    },
  ],
};

let home: string;
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "catalog-client-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_ENV_FILE", join(home, ".env"));
  vi.stubEnv("MUONROI_CATALOG_URL", endpoint);
  vi.stubEnv("MUONROI_CATALOG_API_KEY", credential);
  vi.stubGlobal("fetch", request.mockReset().mockRejectedValue(new TypeError("offline")));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function warmDisk(): Promise<string> {
  request.mockResolvedValueOnce(Response.json(document));
  await fetchCatalogDocument();
  const dir = join(home, "catalog");
  const files = readdirSync(dir);
  expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
  return join(dir, files[0]!);
}

describe("server catalog and last validated response", () => {
  it("fails with setup guidance when offline on first use, without disclosing credentials", async () => {
    const log = vi.spyOn(logger, "file");
    request.mockRejectedValueOnce(new Error(credential));
    await expect(fetchCatalogDocument()).rejects.toThrow(
      /No valid offline cache.*muonroi-cli models.*MUONROI_CATALOG_URL/,
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain(credential);
  });

  it("checks schema before replacing disk, reuses it offline, then refreshes on recovery", async () => {
    const file = await warmDisk();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(document);
    request
      .mockResolvedValueOnce(Response.json({ ...document, models: [] }))
      .mockResolvedValueOnce(new Response("bad JSON"))
      .mockResolvedValueOnce(new Response("down", { status: 503 }));
    for (let i = 0; i < 4; i++) {
      expect(await fetchCatalogDocument()).toEqual(document);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(document);
    }
    const next = { ...document, version: "2" };
    request.mockResolvedValueOnce(Response.json(next));
    expect(await fetchCatalogDocument()).toEqual(next);
    expect(await fetchCatalogDocument()).toEqual(next);
    expect(request).toHaveBeenCalledTimes(6);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(next);
  });

  it.each([401, 403])("does not accept an offline cache when the server returns %i", async (status) => {
    await warmDisk();
    request.mockResolvedValueOnce(new Response("denied", { status }));
    await expect(fetchCatalogDocument()).rejects.toThrow(`HTTP ${status}`);
  });

  it("refuses a corrupt or invalid offline document", async () => {
    const file = await warmDisk();
    for (const invalid of ["{", JSON.stringify({ ...document, models: [] })]) {
      writeFileSync(file, invalid);
      await expect(fetchCatalogDocument()).rejects.toThrow("No valid offline cache");
    }
  });

  it("isolates memory and disk by endpoint, credential and CLI home", async () => {
    request.mockResolvedValueOnce(Response.json(document));
    await fetchCatalogDocument();
    for (const [variable, value] of [
      ["MUONROI_CATALOG_API_KEY", "other"],
      ["MUONROI_CATALOG_API_KEY", undefined],
      ["MUONROI_CATALOG_URL", "https://other.invalid/catalog"],
      ["MUONROI_CLI_HOME", join(home, "other")],
    ] as const) {
      const original = process.env[variable];
      vi.stubEnv(variable, value);
      await expect(fetchCatalogDocument()).rejects.toThrow("No valid offline cache");
      vi.stubEnv(variable, original);
      request.mockResolvedValueOnce(Response.json(document));
      await fetchCatalogDocument();
    }
  });

  it("still boots online if the cache cannot be written", async () => {
    writeFileSync(join(home, "catalog"), "not a directory");
    request.mockResolvedValueOnce(Response.json(document));
    expect(await fetchCatalogDocument()).toEqual(document);
  });
});

describe("registry startup", () => {
  it("hydrates a stored catalog URL and key, clears previous registry data on failure", async () => {
    vi.stubEnv("MUONROI_CATALOG_URL", undefined);
    vi.stubEnv("MUONROI_CATALOG_API_KEY", undefined);
    writeFileSync(join(home, ".env"), `MUONROI_CATALOG_API_KEY=${credential}\nMUONROI_CATALOG_URL=${endpoint}\n`);
    request.mockResolvedValueOnce(Response.json(document));
    await loadCatalog();
    expect(request).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ headers: { "X-API-Key": credential }, redirect: "error" }),
    );
    expect(getModelIds()).toEqual(["example-id"]);
    expect(SWITCH_PROVIDER_ORDER).toEqual(["example"]);
    vi.stubEnv("MUONROI_CATALOG_URL", "https://other.invalid");
    vi.stubEnv("MUONROI_CATALOG_API_KEY", "other");
    await expect(loadCatalog()).rejects.toThrow("No valid offline cache");
    expect(getModelIds()).toEqual([]);
    expect(SWITCH_PROVIDER_ORDER).toEqual([]);
    expect(isLoading).toBe(false);
  });

  it.each([undefined, "loopback-key"])("does not send a stored service key to a URL override (key %s)", async (key) => {
    vi.stubEnv("MUONROI_CATALOG_API_KEY", key);
    writeFileSync(join(home, ".env"), "MUONROI_CATALOG_API_KEY=hosted-credential\n");
    request.mockResolvedValueOnce(Response.json(document));
    await loadCatalog();
    expect(request).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ headers: key ? { "X-API-Key": key } : {} }),
    );
  });

  it("does not send an ambient hosted credential to a stored alternative URL", async () => {
    vi.stubEnv("MUONROI_CATALOG_URL", undefined);
    writeFileSync(join(home, ".env"), `MUONROI_CATALOG_URL=${endpoint}\n`);
    request.mockResolvedValueOnce(Response.json(document));
    await loadCatalog();
    expect(request).toHaveBeenCalledWith(
      DEFAULT_CATALOG_URL,
      expect.objectContaining({ headers: { "X-API-Key": credential } }),
    );
  });
});
