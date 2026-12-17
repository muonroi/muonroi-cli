import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadTokens, saveTokens } from "../token-store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "token-atomic-"));
  process.env.MUONROI_AUTH_DIR = dir;
});
afterEach(() => {
  delete process.env.MUONROI_AUTH_DIR;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const tokens = (n: number) => ({
  accessToken: `fixture-access-${n}`,
  refreshToken: `fixture-refresh-${n}`,
  expiresAt: n,
});

describe("saveTokens is atomic", () => {
  it("leaves only the target file (no temp leftovers) and always a complete JSON document", async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => saveTokens("openai", tokens(i))));
    expect(readdirSync(dir)).toEqual(["openai.json"]);
    const loaded = await loadTokens("openai");
    expect(loaded?.accessToken).toMatch(/^fixture-access-\d$/);
  });

  it("a reader racing with writers never sees a truncated file", async () => {
    await saveTokens("openai", tokens(0));
    let bad = 0;
    const readers = (async () => {
      for (let i = 0; i < 50; i++) if (!(await loadTokens("openai"))?.accessToken) bad++;
    })();
    await Promise.all([readers, ...Array.from({ length: 20 }, (_, i) => saveTokens("openai", tokens(i + 1)))]);
    expect(bad).toBe(0);
  });
});
