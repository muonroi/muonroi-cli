import { beforeEach, describe, expect, it } from "vitest";
import { __resetStatusBarStoreForTests, statusBarStore } from "../../../state/status-bar-store.js";
import type { SlashContext } from "../registry.js";

// Import to trigger self-registration
import "../cost.js";

import { dispatchSlash } from "../registry.js";

const makeCtx = (): SlashContext => ({
  cwd: "/tmp",
  tenantId: "local",
  defaultProvider: "anthropic",
  defaultModel: "claude-sonnet-4-20250514",
});

describe("handleCostSlash", () => {
  beforeEach(() => {
    __resetStatusBarStoreForTests();
  });

  it("returns formatted output with default (zeroed) store state", async () => {
    const result = await dispatchSlash("cost", [], makeCtx());
    expect(result).toBeTypeOf("string");
    expect(result).toContain("Provider: (none)");
    expect(result).toContain("Model:    (none)");
    expect(result).toContain("Tier:     hot");
    expect(result).toContain("0 in / 0 out");
    expect(result).toContain("$0.0000");
    expect(result).toContain("$0.00");
    expect(result).toContain("0.0%");
  });

  it("returns formatted output with populated store state", async () => {
    statusBarStore.setState({
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      tier: "hot",
      in_tokens: 5000,
      out_tokens: 1200,
      session_usd: 0.034,
      month_usd: 2.5,
      cap_usd: 15,
      current_pct: 16.7,
    });

    const result = await dispatchSlash("cost", [], makeCtx());
    expect(result).toBeTypeOf("string");
    expect(result).toContain("Provider: anthropic");
    expect(result).toContain("Model:    claude-sonnet-4-20250514");
    expect(result).toContain("Tier:     hot");
    expect(result).toContain("5000 in / 1200 out");
    expect(result).toContain("Run:      $0.0340");
    expect(result).toContain("Month:    $2.5000 / $15.00 (16.7%)");
  });

  it("shows run, session (incl. detached jobs) and detached-job lines", async () => {
    statusBarStore.setState({ session_usd: 0.4, session_total_usd: 22.92, detached_usd: 7.5 });
    const result = (await dispatchSlash("cost", [], makeCtx())) as string;
    expect(result).toContain("Run:      $0.4000 (this process)");
    expect(result).toContain("Session:  $22.9200 (incl. detached jobs)");
    expect(result).toContain("Detached: $7.5000 (background jobs of this session)");
  });

  it("says when the session total is not known yet", async () => {
    statusBarStore.setState({ session_usd: 0.4, session_total_usd: undefined, detached_usd: undefined });
    const result = (await dispatchSlash("cost", [], makeCtx())) as string;
    expect(result).toContain("Run:      $0.4000 (this process)");
    expect(result).toContain("Session:  (not loaded)");
    expect(result).toContain("Detached: (not loaded)");
  });

  it("says unknown, and that caps do not count it, when the run used an unpriced model", async () => {
    statusBarStore.setState({ session_usd: 0.4, session_total_usd: 22.92, detached_usd: 7.5, spend_unknown: true });
    const result = (await dispatchSlash("cost", [], makeCtx())) as string;
    expect(result).toContain("Run:      unknown");
    expect(result).toContain("Session:  unknown");
    expect(result).toContain("Detached: $7.5000 (background jobs of this session) (excludes unpriced models)");
    expect(result).toMatch(/Month: .*\(excludes unpriced models; spend caps do not count them\)/);
  });

  it("marks only the Session unknown when earlier usage of a resumed session was unpriced", async () => {
    statusBarStore.setState({ session_usd: 0.4, session_total_usd: 22.92, session_spend_unknown: true });
    const result = (await dispatchSlash("cost", [], makeCtx())) as string;
    expect(result).toContain("Run:      $0.4000 (this process)");
    expect(result).toContain("Session:  unknown");
  });

  it("handleCostSlash returns a string (may be async for EE stats)", async () => {
    const { handleCostSlash } = await import("../cost.js");
    const result = await handleCostSlash([], makeCtx());
    expect(typeof result).toBe("string");
  });
});
