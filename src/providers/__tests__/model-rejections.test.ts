import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MODEL_REJECTION_TTL_MS,
  recordModelRejection,
  rejectedModelEntries,
  rejectedModels,
} from "../model-rejections.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "model-rejections-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_MODEL_REJECTION_TTL_HOURS", "");
});
afterEach(() => {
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
});
