/**
 * ROUTE-06 Integration Test: Cap-driven downgrade overrides classifier output.
 *
 * All tiers of the routed provider exceed the budget, even with a different user default.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type StubHandle, startStubEEServer } from "../../src/__test-stubs__/ee-server.js";
import { createEEClient } from "../../src/ee/client.js";
import { setDefaultEEClient } from "../../src/ee/intercept.js";
import { loadCatalog } from "../../src/models/registry.js";
import { type DecideOpts, decide } from "../../src/router/decide.js";
import { midstreamPolicy } from "../../src/usage/midstream.js";
import * as settings from "../../src/utils/settings.js";

describe("ROUTE-06: cap-driven downgrade overrides classifier", () => {
  let home: string;
  let stub: StubHandle;

  beforeAll(async () => {
    await loadCatalog();
    // The active route must not inherit a different provider from user settings.
    vi.spyOn(settings, "getDefaultProvider").mockReturnValue("stepfun");
    // Create tmpdir home with extremely low cap so even haiku breaches.
    // Haiku costs ~$0.0009 for 4k/1k tokens; cap at $0.0001 forces downgrade chain.
    home = await fs.mkdtemp(path.join(os.tmpdir(), "muonroi-cap-router-"));
    await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ cap: { monthly_usd: 0.0001 } }));

    // EE stub that returns null (both warm/cold fail -> fallback to defaultModel)
    stub = await startStubEEServer({});
    setDefaultEEClient(createEEClient({ baseUrl: `http://localhost:${stub.port}` }));
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await stub.stop();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  beforeEach(() => {
    midstreamPolicy.clear();
  });

  it("downgrades and sets cap_overridden when all models breach cap", async () => {
    const opts: DecideOpts = {
      tenantId: "local",
      cwd: process.cwd(),
      defaultModel: "claude-opus-5-5",
      defaultProvider: "anthropic",
      homeOverride: home,
    };

    const result = await decide("create file foo.ts", opts);

    expect(result.cap_overridden).toBe(true);
    expect(result.reason).toContain("cap-driven-downgrade");
    // With $0.0001 cap, entire chain exhausted -> HALT
    expect(result.model).toBe("HALT");
    expect(result.tier).toBe("degraded");
  });

  it("returns HALT immediately when midstreamPolicy.refuseNext() is true", async () => {
    midstreamPolicy.forceRefuseNext();

    const opts: DecideOpts = {
      tenantId: "local",
      cwd: process.cwd(),
      defaultModel: "claude-opus-5-5",
      defaultProvider: "anthropic",
      homeOverride: home,
    };

    const result = await decide("create file foo.ts", opts);

    expect(result.cap_overridden).toBe(true);
    expect(result.model).toBe("HALT");
    expect(result.tier).toBe("degraded");
    expect(result.reason).toContain("cap-halt");
  });
});
