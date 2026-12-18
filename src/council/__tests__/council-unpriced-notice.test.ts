/**
 * The council path tells the user once that an unpriced (custom provider) model is outside spend caps,
 * and flags the run spend as unknown instead of adding a fake $0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../storage/index.js", () => ({ recordUsageEvent: vi.fn() }));
vi.mock("../../utils/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../models/registry.js", () => ({
  getModelInfo: (id: string) =>
    id.startsWith("custom/") ? { custom: true } : { inputPrice: 1, outputPrice: 2, cachedInputPrice: 0.1 },
}));

import { __resetStatusBarStoreForTests, statusBarStore } from "../../state/status-bar-store.js";
import { recordCouncilUsage } from "../llm.js";

const usage = { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0 };

describe("recordCouncilUsage with an unpriced model", () => {
  let emitted: Array<Record<string, unknown>>;
  beforeEach(() => {
    __resetStatusBarStoreForTests();
    emitted = [];
    (globalThis as Record<string, unknown>).__muonroiAgentRuntime = {
      emitEvent: (e: Record<string, unknown>) => emitted.push(e),
    };
  });
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__muonroiAgentRuntime;
  });

  it("flags the run unknown and emits one warning toast across repeated calls", () => {
    recordCouncilUsage("s1", "gpt-priced", usage);
    expect(statusBarStore.getState().spend_unknown).toBeFalsy();
    expect(emitted).toHaveLength(0);

    recordCouncilUsage("s1", "custom/m1", usage);
    recordCouncilUsage("s1", "custom/m1", usage);
    recordCouncilUsage("s1", "custom/m2", usage);

    expect(statusBarStore.getState().spend_unknown).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ kind: "toast", level: "warn" });
    expect(String(emitted[0]!.text)).toContain("custom/m1 has no published price");
    expect(String(emitted[0]!.text)).toContain("spend caps and budgets do not count it");
  });
});
