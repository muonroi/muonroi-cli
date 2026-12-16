import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog } from "../models/registry.js";

// Hoisted ESM mock: settings reads never reach the developer's real files.
const fixture = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  user: {} as Record<string, unknown>,
}));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const settingsKind = (file: unknown) => {
    const name = String(file).replace(/\\/g, "/");
    if (name.endsWith("/user-settings.json")) return "user";
    if (name.endsWith("/.muonroi-cli/settings.json")) return "project";
    return undefined;
  };
  return {
    ...actual,
    existsSync: (file: Parameters<typeof actual.existsSync>[0]) =>
      settingsKind(file) ? true : actual.existsSync(file),
    readFileSync: (file: Parameters<typeof actual.readFileSync>[0], ...args: unknown[]) => {
      const kind = settingsKind(file);
      if (kind) return JSON.stringify(fixture[kind]);
      return Reflect.apply(actual.readFileSync, actual, [file, ...args]);
    },
    writeFileSync: () => {
      throw new Error("Settings tests must not write files");
    },
  };
});

import * as settings from "./settings.js";

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fixture.project = {};
  fixture.user = {};
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fixture.project = {};
  fixture.user = {};
});

describe("explicit orchestrator model preference", () => {
  it("preserves env > project > mode > user provenance without inventing fallback", () => {
    vi.stubEnv("MUONROI_MODEL", "env-fixture");
    fixture.project = { model: "project-fixture" };
    fixture.user = { defaultModel: "user-fixture", modeModels: { ask: "mode-fixture" } };
    expect(settings.getExplicitModelPreference("ask")).toEqual({ modelId: "env-fixture", source: "env" });
    vi.stubEnv("MUONROI_MODEL", "");
    expect(settings.getExplicitModelPreference("ask")).toEqual({ modelId: "project-fixture", source: "project" });
    fixture.project = {};
    expect(settings.getExplicitModelPreference("ask")).toEqual({ modelId: "mode-fixture", source: "mode" });
    expect(settings.getExplicitModelPreference()).toEqual({ modelId: "user-fixture", source: "user" });
    fixture.user = {};
    expect(settings.getExplicitModelPreference("ask")).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe("normalizeSandboxMode", () => {
  it("returns shuru for shuru input", async () => {
    const { normalizeSandboxMode } = await import("./settings");
    expect(normalizeSandboxMode("shuru")).toBe("shuru");
  });

  it("returns off for any other input", async () => {
    const { normalizeSandboxMode } = await import("./settings");
    expect(normalizeSandboxMode("invalid")).toBe("off");
    expect(normalizeSandboxMode(undefined)).toBe("off");
    expect(normalizeSandboxMode(null)).toBe("off");
    expect(normalizeSandboxMode(42)).toBe("off");
  });
});

describe("normalizeSandboxSettings", () => {
  it("returns empty object for non-object input", async () => {
    const { normalizeSandboxSettings } = await import("./settings");
    expect(normalizeSandboxSettings(null)).toEqual({});
    expect(normalizeSandboxSettings("string")).toEqual({});
    expect(normalizeSandboxSettings(undefined)).toEqual({});
    expect(normalizeSandboxSettings([])).toEqual({});
  });

  it("normalizes valid fields", async () => {
    const { normalizeSandboxSettings } = await import("./settings");
    const result = normalizeSandboxSettings({
      allowNet: true,
      allowedHosts: ["api.openai.com", ""],
      cpus: 4,
      memory: 2048,
      ports: ["3000:3000", "bad", "8080:8080"],
    });
    expect(result.allowNet).toBe(true);
    expect(result.allowedHosts).toEqual(["api.openai.com"]);
    expect(result.cpus).toBe(4);
    expect(result.memory).toBe(2048);
    expect(result.ports).toEqual(["3000:3000", "8080:8080"]);
  });

  it("ignores non-positive numbers for cpus and memory", async () => {
    const { normalizeSandboxSettings } = await import("./settings");
    const result = normalizeSandboxSettings({ cpus: 0, memory: -1 });
    expect(result.cpus).toBeUndefined();
    expect(result.memory).toBeUndefined();
  });

  it("normalizes secrets", async () => {
    const { normalizeSandboxSettings } = await import("./settings");
    const result = normalizeSandboxSettings({
      secrets: [{ name: "API_KEY", fromEnv: "MY_KEY", hosts: ["api.example.com"] }, { name: "", fromEnv: "BAD" }, null],
    });
    expect(result.secrets).toHaveLength(1);
    expect(result.secrets![0].name).toBe("API_KEY");
  });
});

describe("mergeSandboxSettings", () => {
  it("returns empty when both undefined", async () => {
    const { mergeSandboxSettings } = await import("./settings");
    expect(mergeSandboxSettings(undefined, undefined)).toEqual({});
  });

  it("returns base when override is undefined", async () => {
    const { mergeSandboxSettings } = await import("./settings");
    const result = mergeSandboxSettings({ allowNet: true, cpus: 2 }, undefined);
    expect(result.allowNet).toBe(true);
    expect(result.cpus).toBe(2);
  });

  it("override takes precedence", async () => {
    const { mergeSandboxSettings } = await import("./settings");
    const result = mergeSandboxSettings({ allowNet: true, cpus: 2 }, { allowNet: false, memory: 1024 });
    expect(result.allowNet).toBe(false);
    expect(result.cpus).toBe(2);
    expect(result.memory).toBe(1024);
  });
});

describe("isReservedSubagentName", () => {
  it("identifies reserved names", async () => {
    const { isReservedSubagentName } = await import("./settings");
    expect(isReservedSubagentName("general")).toBe(true);
    expect(isReservedSubagentName("explore")).toBe(true);
    expect(isReservedSubagentName("vision")).toBe(true);
    expect(isReservedSubagentName("verify")).toBe(true);
    expect(isReservedSubagentName("computer")).toBe(true);
  });

  it("trims and lowercases input", async () => {
    const { isReservedSubagentName } = await import("./settings");
    expect(isReservedSubagentName("  General  ")).toBe(true);
    expect(isReservedSubagentName("EXPLORE")).toBe(true);
  });

  it("rejects non-reserved names", async () => {
    const { isReservedSubagentName } = await import("./settings");
    expect(isReservedSubagentName("my-agent")).toBe(false);
    expect(isReservedSubagentName("custom")).toBe(false);
  });
});

describe("parseSubAgentsRawList", () => {
  it("returns empty for non-array input", async () => {
    const { parseSubAgentsRawList } = await import("./settings");
    expect(parseSubAgentsRawList(null)).toEqual([]);
    expect(parseSubAgentsRawList("string")).toEqual([]);
    expect(parseSubAgentsRawList(42)).toEqual([]);
  });

  it("filters invalid entries", async () => {
    const { parseSubAgentsRawList } = await import("./settings");
    const result = parseSubAgentsRawList([
      null,
      { name: "", model: "deepseek-v4-flash", instruction: "test" },
      { name: "explore", model: "deepseek-v4-flash", instruction: "reserved" },
    ]);
    expect(result).toEqual([]);
  });

  it("deduplicates by lowercase name", async () => {
    const { parseSubAgentsRawList } = await import("./settings");
    const result = parseSubAgentsRawList([
      { name: "MyAgent", model: "deepseek-v4-flash", instruction: "first" },
      { name: "myagent", model: "deepseek-v4-flash", instruction: "dupe" },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("MyAgent");
  });
});

describe("resolveTelegramStreamSettings", () => {
  it("returns defaults when settings undefined", async () => {
    const { resolveTelegramStreamSettings } = await import("./settings");
    const result = resolveTelegramStreamSettings(undefined);
    expect(result.streaming).toBe("partial");
    expect(result.typingIndicator).toBe(true);
    expect(result.nativeDrafts).toBe(false);
  });

  it("respects explicit off", async () => {
    const { resolveTelegramStreamSettings } = await import("./settings");
    const result = resolveTelegramStreamSettings({ streaming: "off", typingIndicator: false });
    expect(result.streaming).toBe("off");
    expect(result.typingIndicator).toBe(false);
  });
});

describe("resolveTelegramAudioInputSettings", () => {
  it("returns defaults when settings undefined", async () => {
    const { resolveTelegramAudioInputSettings } = await import("./settings");
    const result = resolveTelegramAudioInputSettings(undefined);
    expect(result.enabled).toBe(true);
    expect(result.language).toBe("en");
  });

  it("respects explicit values", async () => {
    const { resolveTelegramAudioInputSettings } = await import("./settings");
    const result = resolveTelegramAudioInputSettings({
      audioInput: { enabled: false, language: "vi" },
    });
    expect(result.enabled).toBe(false);
    expect(result.language).toBe("vi");
  });
});

describe("getProviderStallRetries", () => {
  it("defaults to 1 when the env var is unset or blank", async () => {
    vi.unstubAllEnvs();
    const { getProviderStallRetries } = await import("./settings");
    expect(getProviderStallRetries()).toBe(1);
    vi.stubEnv("MUONROI_PROVIDER_STALL_RETRIES", "");
    expect(getProviderStallRetries()).toBe(1);
  });

  it("honours an in-range override (0 disables, up to 5)", async () => {
    const { getProviderStallRetries } = await import("./settings");
    vi.stubEnv("MUONROI_PROVIDER_STALL_RETRIES", "0");
    expect(getProviderStallRetries()).toBe(0);
    vi.stubEnv("MUONROI_PROVIDER_STALL_RETRIES", "3");
    expect(getProviderStallRetries()).toBe(3);
    vi.stubEnv("MUONROI_PROVIDER_STALL_RETRIES", "5");
    expect(getProviderStallRetries()).toBe(5);
  });

  it("falls back to the default for out-of-range or non-numeric values", async () => {
    const { getProviderStallRetries } = await import("./settings");
    for (const bad of ["6", "-1", "abc", "2.5"]) {
      vi.stubEnv("MUONROI_PROVIDER_STALL_RETRIES", bad);
      // "2.5" floors to 2 (in range) — only the others fall back.
      if (bad === "2.5") {
        expect(getProviderStallRetries()).toBe(2);
      } else {
        expect(getProviderStallRetries()).toBe(1);
      }
    }
  });
});

describe("getSteerInjectionEnabled", () => {
  it("defaults to true when the env var is unset or blank", async () => {
    vi.unstubAllEnvs();
    const { getSteerInjectionEnabled } = await import("./settings");
    expect(getSteerInjectionEnabled()).toBe(true);
    vi.stubEnv("MUONROI_STEER_INJECTION", "");
    expect(getSteerInjectionEnabled()).toBe(true);
  });

  it("returns false only for an explicit '0'", async () => {
    const { getSteerInjectionEnabled } = await import("./settings");
    vi.stubEnv("MUONROI_STEER_INJECTION", "0");
    expect(getSteerInjectionEnabled()).toBe(false);
  });

  it("returns true for '1' and any other non-'0' value", async () => {
    const { getSteerInjectionEnabled } = await import("./settings");
    for (const v of ["1", "true", "yes", "on", "xyz"]) {
      vi.stubEnv("MUONROI_STEER_INJECTION", v);
      expect(getSteerInjectionEnabled()).toBe(true);
    }
  });
});

describe("normalizeCouncilLanguage (Feature B)", () => {
  it("defaults empty/non-string to auto", async () => {
    const { normalizeCouncilLanguage } = await import("./settings");
    expect(normalizeCouncilLanguage(undefined)).toBe("auto");
    expect(normalizeCouncilLanguage("")).toBe("auto");
    expect(normalizeCouncilLanguage("   ")).toBe("auto");
    expect(normalizeCouncilLanguage(42)).toBe("auto");
  });

  it("lowercases the reserved modes auto/english", async () => {
    const { normalizeCouncilLanguage } = await import("./settings");
    expect(normalizeCouncilLanguage("AUTO")).toBe("auto");
    expect(normalizeCouncilLanguage("  English ")).toBe("english");
  });

  it("preserves a locale label as-is (trimmed, original casing)", async () => {
    const { normalizeCouncilLanguage } = await import("./settings");
    expect(normalizeCouncilLanguage("Vietnamese")).toBe("Vietnamese");
    expect(normalizeCouncilLanguage("  日本語 ")).toBe("日本語");
  });
});

describe("getAutoCompactAbsoluteFloorTokens", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 80000 when no env/setting present", async () => {
    vi.stubEnv("MUONROI_AUTO_COMPACT_ABS_FLOOR", "");
    const { getAutoCompactAbsoluteFloorTokens } = await import("./settings");
    expect(getAutoCompactAbsoluteFloorTokens()).toBe(80_000);
    expect(getAutoCompactAbsoluteFloorTokens(1_000_000)).toBe(0);
  });

  it("honors an in-band env override", async () => {
    vi.stubEnv("MUONROI_AUTO_COMPACT_ABS_FLOOR", "45000");
    const { getAutoCompactAbsoluteFloorTokens } = await import("./settings");
    expect(getAutoCompactAbsoluteFloorTokens()).toBe(45_000);
    expect(getAutoCompactAbsoluteFloorTokens(1_000_000)).toBe(45_000);
  });

  it("treats 0 as an explicit disable (not clamped away)", async () => {
    vi.stubEnv("MUONROI_AUTO_COMPACT_ABS_FLOOR", "0");
    const { getAutoCompactAbsoluteFloorTokens } = await import("./settings");
    expect(getAutoCompactAbsoluteFloorTokens()).toBe(0);
  });

  it("falls back to default on out-of-band / non-numeric env", async () => {
    const { getAutoCompactAbsoluteFloorTokens } = await import("./settings");
    for (const bad of ["1500", "9999999", "abc"]) {
      vi.stubEnv("MUONROI_AUTO_COMPACT_ABS_FLOOR", bad);
      expect(getAutoCompactAbsoluteFloorTokens()).toBe(80_000);
    }
  });

  it("effective floor = min(window×pct, absFloor): bounds a 256K window, no-ops a 128K window", async () => {
    const { getAutoCompactAbsoluteFloorTokens } = await import("./settings");
    vi.stubEnv("MUONROI_AUTO_COMPACT_ABS_FLOOR", "80000");
    const abs = getAutoCompactAbsoluteFloorTokens();
    const pct = 0.4;
    // 256K model: window floor 102400 → capped to 80000
    expect(Math.min(Math.floor(256_000 * pct), abs)).toBe(80_000);
    // 128K model: window floor 51200 < 80000 → unchanged
    expect(Math.min(Math.floor(128_000 * pct), abs)).toBe(51_200);
  });
});
