import {
  existsSync,
  promises as fsp,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentAccountRejections,
  MODEL_REJECTION_TTL_MS,
  recordModelRejection,
  rejectedModelEntries,
} from "../model-rejections.js";

/** modelId -> reason for one provider + auth mode, through the same read the dispatch path uses. */
const rejectedModels = async (provider: string, authMode: "subscription" | "api-key", now?: number) =>
  new Map([...(await rejectedModelEntries(provider, authMode, now))].map(([id, e]) => [id, e.reason]));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "model-rejections-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_MODEL_REJECTION_TTL_HOURS", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const entry = (over: Partial<Parameters<typeof recordModelRejection>[0]> = {}) => ({
  provider: "fixture-provider",
  authMode: "subscription" as const,
  modelId: "fixture-model",
  reason: "HTTP 400: not supported",
  ...over,
});

describe("model rejection store", () => {
  it("records and reads a rejection", async () => {
    await recordModelRejection(entry());
    const rejected = await rejectedModels("fixture-provider", "subscription");
    expect([...rejected.keys()]).toEqual(["fixture-model"]);
    expect(rejected.get("fixture-model")).toBe("HTTP 400: not supported");
  });

  it("returns an empty map when the file is missing", async () => {
    expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(0);
  });

  it("truncates the reason to 200 characters", async () => {
    await recordModelRejection(entry({ reason: "x".repeat(500) }));
    expect((await rejectedModels("fixture-provider", "subscription")).get("fixture-model")).toHaveLength(200);
  });

  it("ignores entries older than the TTL (7 days by default)", async () => {
    await recordModelRejection(entry());
    const now = Date.now();
    expect((await rejectedModels("fixture-provider", "subscription", now + MODEL_REJECTION_TTL_MS - 1000)).size).toBe(
      1,
    );
    expect((await rejectedModels("fixture-provider", "subscription", now + MODEL_REJECTION_TTL_MS + 1000)).size).toBe(
      0,
    );
    expect(MODEL_REJECTION_TTL_MS).toBe(7 * 24 * 3600 * 1000);
  });

  it("honours MUONROI_MODEL_REJECTION_TTL_HOURS", async () => {
    vi.stubEnv("MUONROI_MODEL_REJECTION_TTL_HOURS", "1");
    await recordModelRejection(entry());
    const now = Date.now();
    expect((await rejectedModels("fixture-provider", "subscription", now + 30 * 60_000)).size).toBe(1);
    expect((await rejectedModels("fixture-provider", "subscription", now + 90 * 60_000)).size).toBe(0);
  });

  it("isolates auth modes and providers", async () => {
    await recordModelRejection(entry());
    expect((await rejectedModels("fixture-provider", "api-key")).size).toBe(0);
    expect((await rejectedModels("other-provider", "subscription")).size).toBe(0);
  });

  it("treats a corrupt file as empty without throwing, and recovers on the next record", async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "model-rejections.json"), "{not json");
    expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(0);
    await expect(recordModelRejection(entry())).resolves.toBeUndefined();
    expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(1);
  });

  it("does not throw when the write fails", async () => {
    // A directory where the file should be makes the rename fail.
    mkdirSync(join(home, "model-rejections.json"), { recursive: true });
    await expect(recordModelRejection(entry())).resolves.toBeUndefined();
  });

  it("replaces an existing entry on re-record and refreshes its timestamp", async () => {
    await recordModelRejection(entry({ reason: "first" }));
    const first = (await rejectedModelEntries("fixture-provider", "subscription")).get("fixture-model")!;
    await new Promise((r) => setTimeout(r, 5));
    await recordModelRejection(entry({ reason: "second" }));
    const entries = await rejectedModelEntries("fixture-provider", "subscription");
    expect(entries.size).toBe(1);
    expect(entries.get("fixture-model")!.reason).toBe("second");
    expect(Date.parse(entries.get("fixture-model")!.at)).toBeGreaterThan(Date.parse(first.at));
  });

  describe("durability", () => {
    const busy = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    const file = () => join(home, "model-rejections.json");

    it("aborts a write when the store cannot be read, instead of wiping the other entries", async () => {
      await recordModelRejection(entry({ modelId: "model-a" }));
      const read = vi.spyOn(fsp, "readFile").mockRejectedValueOnce(busy());
      await expect(recordModelRejection(entry({ modelId: "model-b" }))).resolves.toBeUndefined();
      read.mockRestore();
      const ids = [...(await rejectedModels("fixture-provider", "subscription")).keys()];
      expect(ids).toEqual(["model-a"]);
    });

    it("moves a corrupt store aside before writing a fresh one", async () => {
      writeFileSync(file(), "{not json");
      await recordModelRejection(entry());
      expect(readdirSync(home).some((f) => f.startsWith("model-rejections.json.corrupt-"))).toBe(true);
      expect([...(await rejectedModels("fixture-provider", "subscription")).keys()]).toEqual(["fixture-model"]);
    });

    it("reads the file once for all providers and not again while it is unchanged", async () => {
      await recordModelRejection(entry());
      await recordModelRejection(entry({ provider: "other-provider", modelId: "other-model" }));
      const read = vi.spyOn(fsp, "readFile");
      read.mockClear();
      const first = await currentAccountRejections(["fixture-provider", "other-provider"] as never);
      const second = await currentAccountRejections(["fixture-provider", "other-provider"] as never);
      expect(first.map((e) => e.modelId).sort()).toEqual(second.map((e) => e.modelId).sort());
      expect(read.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it("sees a rejection recorded after it cached the file", async () => {
      await recordModelRejection(entry({ modelId: "model-a" }));
      expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(1);
      await recordModelRejection(entry({ modelId: "model-b" }));
      expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(2);
    });

    it("keeps serving the last good read when a later read fails", async () => {
      await recordModelRejection(entry());
      expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(1);
      const later = new Date(Date.now() + 60_000);
      utimesSync(file(), later, later); // make the cache stale so the next read hits the disk
      vi.spyOn(fsp, "readFile").mockRejectedValue(busy());
      expect((await rejectedModels("fixture-provider", "subscription")).size).toBe(1);
    });

    it("prunes expired entries when it writes", async () => {
      const old = new Date(Date.now() - MODEL_REJECTION_TTL_MS - 3600_000).toISOString();
      await recordModelRejection(entry({ modelId: "stale-model", at: old }));
      await recordModelRejection(entry({ modelId: "fresh-model" }));
      const stored = JSON.parse(readFileSync(file(), "utf8")) as { entries: Array<{ modelId: string }> };
      expect(stored.entries.map((e) => e.modelId)).toEqual(["fresh-model"]);
      expect(existsSync(file())).toBe(true);
    });
  });
});
