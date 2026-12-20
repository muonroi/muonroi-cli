/**
 * Goldens pinned before settings.ts is split into per-responsibility modules behind an `export *`
 * barrel (docs/superpowers/plans/2026-12-20-settings-split.md, C0). They pin behaviour the existing
 * suites do not cover, so every move commit proves it changed nothing:
 *   - the runtime export surface of `settings.js` (sorted `Object.keys`);
 *   - saveUserSettings / saveProjectSettings merge semantics;
 *   - getters that had no direct test (shell/LSP merge, base URL, provider toggles, timeouts, …);
 *   - a spy on the settings namespace intercepting a call made from ANOTHER module that imports the
 *     name from "../utils/settings.js" (36 test files rely on this).
 * Corrupt-file refusal, read-error logging and atomic writes live in settings-write-safety.test.ts.
 *
 * Real files under a per-test MUONROI_CLI_HOME and a per-test project dir (process.cwd spied).
 */

import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS, normalizeModelId } from "../../models/registry.js";
import { selectOrchestratorModel } from "../../orchestrator/orchestration-policy.js";
import { PROVIDER_ENDPOINTS } from "../../providers/endpoints.js";
import { ALL_PROVIDER_IDS } from "../../providers/types.js";
import * as settings from "../settings.js";

const EXPORT_SURFACE = [
  "DEFAULT_PROJECT_DOC_MAX_BYTES",
  "effectiveCompactionWindowTokens",
  "ensureFootprintGitignored",
  "formatSkippedModelPinNotice",
  "getApiKey",
  "getAutoCompactAbsoluteFloorTokens",
  "getAutoCompactMinNewTokens",
  "getAutoCompactThresholdPct",
  "getAutoCouncilConfidence",
  "getAutoCouncilMinRoles",
  "getBaseURL",
  "getCatalogDefaultModel",
  "getCouncilExperienceMode",
  "getCouncilLanguage",
  "getCouncilRounds",
  "getCurrentLspSettings",
  "getCurrentModel",
  "getCurrentSandboxMode",
  "getCurrentShellSettings",
  "getDefaultProvider",
  "getDisabledModels",
  "getDisabledProviders",
  "getExplicitModelPreference",
  "getFirstTokenTimeoutMs",
  "getLoopBlockThresholdMs",
  "getModeSpecificModel",
  "getPeakHourPolicy",
  "getPrestreamPhaseMaxPingMs",
  "getProjectDocFallbackFilenames",
  "getProjectDocMaxBytes",
  "getProjectSubAgentModel",
  "getProviderProgressTimeoutMs",
  "getProviderStallRetries",
  "getProviderStallTimeoutMs",
  "getReasoningEffortForModel",
  "getRoleModel",
  "getRoleModels",
  "getRoutingDemoteMin",
  "getRoutingPromoteMax",
  "getSteerInjectionEnabled",
  "getSubAgentBudgetChars",
  "getSubAgentCompactKeepLast",
  "getSubAgentCompactThresholdChars",
  "getTelegramBotToken",
  "getTopLevelCompactHysteresis",
  "getTopLevelCompactKeepLast",
  "getTopLevelCompactTailBudgetChars",
  "getTopLevelCompactThresholdChars",
  "getTopLevelCompactWindowFraction",
  "getTopLevelToolBudgetChars",
  "isAutoCompactAfterTurnEnabled",
  "isAutoCouncilClarifyEnabled",
  "isAutoCouncilEnabled",
  "isAutoCouncilSkipReasoning",
  "isCouncilCostAware",
  "isCouncilMultiProviderPreferred",
  "isFirstTurnToolsEnabledByProject",
  "isLoopProfileEnabled",
  "isModelDisabled",
  "isModelPinnedByProject",
  "isProviderDisabled",
  "isReservedSubagentName",
  "isRouterSubSessionsEnabled",
  "loadMcpServers",
  "loadProjectSettings",
  "loadUserSettings",
  "loadValidSubAgents",
  "mergeLspSettings",
  "mergeSandboxSettings",
  "normalizeAutoCouncilConfidence",
  "normalizeAutoCouncilMinRoles",
  "normalizeCouncilLanguage",
  "normalizeLspSettings",
  "normalizePeakHourPolicy",
  "normalizeSandboxMode",
  "normalizeSandboxSettings",
  "parseSubAgentsRawList",
  "resolveTelegramAudioInputSettings",
  "resolveTelegramStreamSettings",
  "saveApprovedTelegramUserId",
  "saveMcpServers",
  "saveProjectSettings",
  "saveUserSettings",
  "setDefaultProvider",
  "setModelDisabled",
  "setProviderDisabled",
  "takeSkippedModelPin",
];

let tmpRoot: string;
let userSettingsPath: string;
let projectDir: string;
let projectSettingsPath: string;

const readUser = (): Record<string, any> => JSON.parse(nodeFs.readFileSync(userSettingsPath, "utf8"));
const readProject = (): Record<string, any> => JSON.parse(nodeFs.readFileSync(projectSettingsPath, "utf8"));
const writeUser = (value: unknown): void => nodeFs.writeFileSync(userSettingsPath, JSON.stringify(value));
const writeProject = (value: unknown): void => {
  nodeFs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
  nodeFs.writeFileSync(projectSettingsPath, JSON.stringify(value));
};

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  tmpRoot = nodeFs.mkdtempSync(path.join(os.tmpdir(), "ssg-settings-"));
  const cliHome = path.join(tmpRoot, ".muonroi-cli");
  nodeFs.mkdirSync(cliHome, { recursive: true });
  vi.stubEnv("MUONROI_CLI_HOME", cliHome);
  for (const name of [
    "MUONROI_MODEL",
    "MUONROI_BASE_URL",
    "TELEGRAM_BOT_TOKEN",
    "MUONROI_LOOP_BLOCK_THRESHOLD_MS",
    "MUONROI_IDEAL_RUN",
  ]) {
    vi.stubEnv(name, undefined);
  }
  userSettingsPath = path.join(cliHome, "user-settings.json");
  projectDir = path.join(tmpRoot, "project");
  nodeFs.mkdirSync(projectDir, { recursive: true });
  projectSettingsPath = path.join(projectDir, ".muonroi-cli", "settings.json");
  vi.spyOn(process, "cwd").mockReturnValue(projectDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  nodeFs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("export surface", () => {
  it("the runtime value exports of settings.js are exactly the pre-split set", async () => {
    const mod = await import("../settings.js");
    expect(Object.keys(mod).sort()).toEqual(EXPORT_SURFACE);
  });
});

describe("spy on the settings namespace reaches another module's call", () => {
  it("vi.spyOn(settings, 'isModelDisabled') intercepts selectOrchestratorModel's default predicate", () => {
    const provider = MODELS.find((m) => MODELS.filter((r) => r.provider === m.provider).length >= 2)?.provider;
    expect(provider, "fixture catalog needs a provider with two models").toBeDefined();
    const first = selectOrchestratorModel(provider as string);
    const spy = vi.spyOn(settings, "isModelDisabled").mockImplementation((id: string) => id === first.id);
    const second = selectOrchestratorModel(provider as string);
    expect(spy).toHaveBeenCalled();
    expect(second.id).not.toBe(first.id);
  });

  it("vi.spyOn(settings, 'loadUserSettings') intercepts the custom-provider reader", async () => {
    const { getCustomProviders } = await import("../../providers/custom/config.js");
    vi.spyOn(settings, "loadUserSettings").mockReturnValue({
      customProviders: {
        acme: { protocol: "openai-chat", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "ACME_KEY", models: ["m1"] },
      },
    });
    expect(getCustomProviders().map((c) => c.name)).toEqual(["acme"]);
  });
});

describe("saveUserSettings merge semantics", () => {
  it("deep-merges telegram (audioInput, sessionsByUserId) and keeps unrelated keys", () => {
    writeUser({
      roleModels: { verify: "keep-me" },
      telegram: {
        botToken: "old",
        approvedUserIds: [1],
        audioInput: { enabled: false, language: "fr" },
        sessionsByUserId: { "1": "s1" },
      },
    });
    settings.saveUserSettings({
      telegram: { botToken: "new", audioInput: { language: "de" }, sessionsByUserId: { "2": "s2" } },
    });
    expect(readUser()).toEqual({
      roleModels: { verify: "keep-me" },
      telegram: {
        botToken: "new",
        approvedUserIds: [1],
        audioInput: { enabled: false, language: "de" },
        sessionsByUserId: { "1": "s1", "2": "s2" },
      },
    });
  });

  it("an mcp update without servers keeps the stored servers; with servers replaces them", () => {
    const server = { id: "docs", label: "docs", enabled: true, transport: "stdio", command: "docs-mcp" };
    writeUser({ mcp: { servers: [server] } });
    settings.saveUserSettings({ mcp: {} });
    expect(readUser().mcp).toEqual({ servers: [server] });
    settings.saveUserSettings({ mcp: { servers: [] } });
    expect(readUser().mcp).toEqual({ servers: [] });
    nodeFs.rmSync(userSettingsPath);
    settings.saveUserSettings({ mcp: {} });
    expect(readUser().mcp).toEqual({ servers: [] });
  });

  it("defaultModel: aliases normalize; a <custom>/<model> id is kept verbatim", () => {
    const aliased = MODELS.find((m) => (m.aliases?.length ?? 0) > 0);
    expect(aliased, "fixture catalog needs an aliased model").toBeDefined();
    settings.saveUserSettings({ defaultModel: aliased!.aliases![0] });
    expect(readUser().defaultModel).toBe(aliased!.id);

    // An official gateway prefix ("<prefix>/<id>") normalizes to the catalog row unless <prefix>
    // is a custom provider being saved (or already stored).
    const prefix = MODELS.find((m) => m.id.includes("/"))!.id.split("/")[0]!;
    const isRow = (id: string) => MODELS.some((r) => r.id === id || r.aliases?.includes(id));
    const tail = MODELS.find((m) => !m.id.includes("/") && !isRow(`${prefix}/${m.id}`))!.id;
    const gatewayId = `${prefix}/${tail}`;
    expect(normalizeModelId(gatewayId)).toBe(tail);
    settings.saveUserSettings({ defaultModel: gatewayId });
    expect(readUser().defaultModel).toBe(tail);
    const custom = {
      [prefix]: { protocol: "openai-chat", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "X", models: [tail] },
    };
    settings.saveUserSettings({ customProviders: custom as never, defaultModel: gatewayId });
    expect(readUser().defaultModel).toBe(gatewayId);
    settings.saveUserSettings({ defaultModel: gatewayId });
    expect(readUser().defaultModel).toBe(gatewayId);
  });

  it("normalizes reasoningEffortByModel keys and subAgents models; merges shell and lsp", () => {
    const aliased = MODELS.find((m) => (m.aliases?.length ?? 0) > 0)!;
    writeUser({ shell: { path: "/bin/a" }, lsp: { tool: false, startupTimeoutMs: 5 } });
    settings.saveUserSettings({
      reasoningEffortByModel: { [aliased.aliases![0]!]: "high" },
      subAgents: [{ name: "x", model: aliased.aliases![0]!, instruction: "i" }],
      shell: {},
      lsp: { enabled: false },
    });
    const saved = readUser();
    expect(saved.reasoningEffortByModel).toEqual({ [aliased.id]: "high" });
    expect(saved.subAgents).toEqual([{ name: "x", model: aliased.id, instruction: "i" }]);
    expect(saved.shell).toEqual({ path: "/bin/a" });
    expect(saved.lsp).toEqual(settings.mergeLspSettings({ tool: false, startupTimeoutMs: 5 }, { enabled: false }));
    expect(saved.lsp.tool).toBe(false);
    expect(saved.lsp.enabled).toBe(false);
    expect(saved.lsp.startupTimeoutMs).toBe(5);
  });
});

describe("saveProjectSettings", () => {
  it("merges into the stored file, normalizes model, and gitignores the footprint in a git repo", () => {
    const aliased = MODELS.find((m) => (m.aliases?.length ?? 0) > 0)!;
    nodeFs.mkdirSync(path.join(projectDir, ".git"));
    writeProject({ firstTurnTools: true, lsp: { tool: false } });
    settings.saveProjectSettings({ model: aliased.aliases![0], lsp: { autoInstall: false } }, projectDir);
    const saved = readProject();
    expect(saved.firstTurnTools).toBe(true);
    expect(saved.model).toBe(aliased.id);
    expect(saved.lsp).toEqual(settings.mergeLspSettings({ tool: false }, { autoInstall: false }));
    expect(nodeFs.readFileSync(path.join(projectDir, ".gitignore"), "utf8")).toContain(".muonroi-cli/");
  });

  it("defaults cwd to process.cwd()", () => {
    settings.saveProjectSettings({ subAgentModel: "w" });
    expect(readProject()).toEqual({ subAgentModel: "w" });
  });
});

describe("pure LSP merge", () => {
  it("override wins per field, builtins merge, servers come from whichever side set them", () => {
    const server = { id: "s", command: "c", extensions: [".x"] };
    const merged = settings.mergeLspSettings(
      { enabled: false, builtins: { typescript: { enabled: false } } as never, servers: [server] },
      { tool: false, builtins: { python: { command: " py " } } as never },
    );
    expect(merged).toEqual({
      enabled: false,
      tool: false,
      autoInstall: true,
      startupTimeoutMs: 30_000,
      requestTimeoutMs: 30_000,
      diagnosticsDebounceMs: 200,
      builtins: { typescript: { enabled: false }, python: { command: "py" } },
      servers: [server],
    });
    expect(settings.mergeLspSettings(undefined, undefined).servers).toEqual([]);
  });
});

describe("project-scoped getters", () => {
  it("shell: project keys override user keys", () => {
    writeUser({ shell: { kind: "bash", path: "/user/sh" } });
    writeProject({ shell: { path: "/project/sh" } });
    expect(settings.getCurrentShellSettings()).toEqual({ kind: "bash", path: "/project/sh" });
  });

  it("getProjectSubAgentModel trims and treats blank as unset", () => {
    expect(settings.getProjectSubAgentModel()).toBeUndefined();
    writeProject({ subAgentModel: "  w-model  " });
    expect(settings.getProjectSubAgentModel()).toBe("w-model");
    writeProject({ subAgentModel: "   " });
    expect(settings.getProjectSubAgentModel()).toBeUndefined();
  });

  it("isRouterSubSessionsEnabled: only an explicit false disables", () => {
    expect(settings.isRouterSubSessionsEnabled()).toBe(true);
    writeProject({ routerSubSessions: "false" });
    expect(settings.isRouterSubSessionsEnabled()).toBe(true);
    writeProject({ routerSubSessions: false });
    expect(settings.isRouterSubSessionsEnabled()).toBe(false);
  });

  it("a corrupt project file reads as unset for every project getter", () => {
    nodeFs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
    nodeFs.writeFileSync(projectSettingsPath, '{"routerSubSessions": false,');
    expect(settings.loadProjectSettings()).toEqual({});
    expect(settings.isRouterSubSessionsEnabled()).toBe(true);
    expect(settings.getProjectSubAgentModel()).toBeUndefined();
    expect(settings.isModelPinnedByProject()).toBe(false);
  });
});

describe("model getters", () => {
  it("getModeSpecificModel: env model suppresses it; otherwise the normalized mode model", () => {
    const aliased = MODELS.find((m) => (m.aliases?.length ?? 0) > 0)!;
    expect(settings.getModeSpecificModel("agent")).toBeUndefined();
    writeUser({ modeModels: { agent: aliased.aliases![0] } });
    expect(settings.getModeSpecificModel("agent")).toBe(aliased.id);
    vi.stubEnv("MUONROI_MODEL", "env-model");
    expect(settings.getModeSpecificModel("agent")).toBeUndefined();
  });

  it("getBaseURL: env override, explicit provider endpoint, unknown provider throws", () => {
    const provider = (Object.keys(PROVIDER_ENDPOINTS) as Array<keyof typeof PROVIDER_ENDPOINTS>).find(
      (p) => PROVIDER_ENDPOINTS[p]?.apiBase,
    )!;
    expect(settings.getBaseURL(provider)).toBe(PROVIDER_ENDPOINTS[provider].apiBase);
    expect(() => settings.getBaseURL("no-such-provider")).toThrow('No API base URL for provider "no-such-provider"');
    vi.stubEnv("MUONROI_BASE_URL", "http://127.0.0.1:9/override");
    expect(settings.getBaseURL("no-such-provider")).toBe("http://127.0.0.1:9/override");
  });
});

describe("provider toggles", () => {
  it("setProviderDisabled adds and removes, persists, and returns the new list", () => {
    const [a, b] = ALL_PROVIDER_IDS;
    writeUser({ disabledProviders: [a] });
    expect(settings.setProviderDisabled(b!, true)).toEqual([a, b]);
    expect(readUser().disabledProviders).toEqual([a, b]);
    expect(settings.setProviderDisabled(a!, false)).toEqual([b]);
    expect(settings.isProviderDisabled(a!)).toBe(false);
    expect(settings.isProviderDisabled(b!)).toBe(true);
  });
});

describe("knobs", () => {
  it("getLoopBlockThresholdMs: default 2000, 0 disables, in-band honoured, out-of-band default", () => {
    expect(settings.getLoopBlockThresholdMs()).toBe(2_000);
    vi.stubEnv("MUONROI_LOOP_BLOCK_THRESHOLD_MS", "0");
    expect(settings.getLoopBlockThresholdMs()).toBe(0);
    vi.stubEnv("MUONROI_LOOP_BLOCK_THRESHOLD_MS", "750.9");
    expect(settings.getLoopBlockThresholdMs()).toBe(750);
    vi.stubEnv("MUONROI_LOOP_BLOCK_THRESHOLD_MS", "100");
    expect(settings.getLoopBlockThresholdMs()).toBe(2_000);
    vi.stubEnv("MUONROI_LOOP_BLOCK_THRESHOLD_MS", "x");
    expect(settings.getLoopBlockThresholdMs()).toBe(2_000);
  });

  it("getCouncilRounds: default 3, capped at 5, below 1 falls back", () => {
    expect(settings.getCouncilRounds()).toBe(3);
    writeUser({ councilRounds: 9 });
    expect(settings.getCouncilRounds()).toBe(5);
    writeUser({ councilRounds: 0 });
    expect(settings.getCouncilRounds()).toBe(3);
    writeUser({ councilRounds: 2 });
    expect(settings.getCouncilRounds()).toBe(2);
  });

  it("getProjectDocMaxBytes: default 32 KiB, floors, 0 allowed, negative falls back", () => {
    expect(settings.getProjectDocMaxBytes()).toBe(settings.DEFAULT_PROJECT_DOC_MAX_BYTES);
    expect(settings.DEFAULT_PROJECT_DOC_MAX_BYTES).toBe(32 * 1024);
    writeUser({ projectDocMaxBytes: 100.7 });
    expect(settings.getProjectDocMaxBytes()).toBe(100);
    writeUser({ projectDocMaxBytes: 0 });
    expect(settings.getProjectDocMaxBytes()).toBe(0);
    writeUser({ projectDocMaxBytes: -1 });
    expect(settings.getProjectDocMaxBytes()).toBe(settings.DEFAULT_PROJECT_DOC_MAX_BYTES);
  });
});

describe("telegram", () => {
  it("getTelegramBotToken: trimmed env wins over the trimmed setting", () => {
    expect(settings.getTelegramBotToken()).toBeUndefined();
    writeUser({ telegram: { botToken: "  from-file  " } });
    expect(settings.getTelegramBotToken()).toBe("from-file");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "  from-env ");
    expect(settings.getTelegramBotToken()).toBe("from-env");
  });

  it("saveApprovedTelegramUserId appends once and keeps the other telegram fields", () => {
    writeUser({ telegram: { botToken: "t", approvedUserIds: [1], streaming: "off" } });
    settings.saveApprovedTelegramUserId(2);
    settings.saveApprovedTelegramUserId(2);
    const telegram = readUser().telegram;
    expect(telegram.approvedUserIds).toEqual([1, 2]);
    expect(telegram.botToken).toBe("t");
    expect(telegram.streaming).toBe("off");
  });
});
