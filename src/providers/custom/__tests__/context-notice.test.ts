import { describe, expect, it } from "vitest";
import type { ModelInfo } from "../../../types/index.js";
import { describeContextWindows, hasUnknownContextWindow, takeNoAutoCompactionNotice } from "../context-notice.js";

const row = (over: Partial<ModelInfo>): ModelInfo =>
  ({ id: "kimi/kimi-k2", name: "kimi-k2", provider: "kimi", custom: true, ...over }) as ModelInfo;

describe("no auto-compaction notice", () => {
  it("warns once per model for a custom row with no context window, naming the setting to add", () => {
    const info = row({ id: "notice-a/m1", name: "m1", provider: "notice-a" });
    expect(hasUnknownContextWindow(info)).toBe(true);
    const text = takeNoAutoCompactionNotice(info);
    expect(text).toContain("notice-a/m1 declares no context window: auto-compaction is off");
    expect(text).toContain('customProviders.notice-a.contextWindow["m1"]');
    expect(takeNoAutoCompactionNotice(info)).toBeUndefined();
    // Another model of the same provider gets its own notice.
    expect(takeNoAutoCompactionNotice(row({ id: "notice-a/m2", name: "m2", provider: "notice-a" }))).toBeDefined();
  });

  it("stays silent for a declared window, an official row and an unknown model", () => {
    expect(takeNoAutoCompactionNotice(row({ id: "notice-b/m", contextWindow: 131072 }))).toBeUndefined();
    expect(takeNoAutoCompactionNotice(row({ id: "official-x", custom: undefined, contextWindow: 0 }))).toBeUndefined();
    expect(takeNoAutoCompactionNotice(undefined)).toBeUndefined();
  });

  it("describes listed models' windows for /provider list", () => {
    expect(describeContextWindows(["a"], undefined)).toBe(
      "unknown (no auto-compaction); set contextWindow in user-settings.json",
    );
    expect(describeContextWindows([], undefined)).toMatch(/^unknown \(no auto-compaction\)/);
    expect(describeContextWindows(["a", "b"], { " a ": 128000 })).toBe("a 128000, b unknown (no auto-compaction)");
    expect(describeContextWindows(["a"], { a: 64000 })).toBe("a 64000");
  });
});
