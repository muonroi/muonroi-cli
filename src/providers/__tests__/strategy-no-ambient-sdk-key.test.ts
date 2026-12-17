/**
 * F0 round 1 (M5) — a factory built without an API key must not let the AI SDK
 * read process.env.<PROVIDER>_API_KEY on its own (that would bypass the
 * subscription-first key policy in providers/keychain.ts). Fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { getProviderStrategy } from "../strategies/registry.js";

const AMBIENT = `sk-ambient-sdk-${"z".repeat(24)}`;

beforeEach(async () => {
  await loadCatalog();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each([
  ["openai", "OPENAI_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
] as const)("%s strategy without an explicit key", (provider, envName) => {
  it("never sends the ambient env key", async () => {
    vi.stubEnv(envName, AMBIENT);
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const h = new Headers(init?.headers);
      seen.push(`${h.get("authorization") ?? ""} ${h.get("x-api-key") ?? ""}`);
      return Response.json({ error: { message: "fixture" } }, { status: 400 });
    });
    const modelId = getTestModelForProvider(provider, "fast");
    const factory = getProviderStrategy(provider).createFactory({});
    await factory(modelId)
      .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }] })
      .catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join("\n")).not.toContain(AMBIENT);
  });
});
