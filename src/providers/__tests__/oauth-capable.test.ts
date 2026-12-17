import { describe, expect, it } from "vitest";
import { isOAuthCapableProvider } from "../auth/oauth-capable.js";
import { listOAuthProviderIds } from "../auth/registry.js";

describe("static OAuth-capable provider list", () => {
  it("covers every provider the OAuth registry can register (fail-closed gate must not lag the registry)", async () => {
    const registered = await listOAuthProviderIds();
    expect(registered.length).toBeGreaterThan(0);
    for (const id of registered) expect(isOAuthCapableProvider(id)).toBe(true);
  });

  it("does not claim providers without a subscription login", () => {
    expect(isOAuthCapableProvider("deepseek")).toBe(false);
    expect(isOAuthCapableProvider("stepfun")).toBe(false);
  });
});
