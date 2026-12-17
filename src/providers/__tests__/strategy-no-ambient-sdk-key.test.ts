/**
 * F0 round 1 (M5) — a factory built without an API key must not let the AI SDK
 * read process.env.<PROVIDER>_API_KEY on its own (that would bypass the
 * subscription-first key policy in providers/keychain.ts). Fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { ProviderKeyMissingError } from "../keychain.js";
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
  it("fails locally with ProviderKeyMissingError: no request, no ambient env key, no placeholder on the wire", async () => {
    vi.stubEnv(envName, AMBIENT);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("a keyless factory must never reach the wire");
    });
    const modelId = getTestModelForProvider(provider, "fast");
    const factory = getProviderStrategy(provider).createFactory({});
    expect(() => factory(modelId)).toThrow(ProviderKeyMissingError);
    expect(() => factory.responses?.(modelId)).toThrow(ProviderKeyMissingError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
