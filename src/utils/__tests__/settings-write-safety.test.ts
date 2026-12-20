/**
 * Settings write safety: a settings file the CLI cannot parse must never be overwritten by a
 * read-modify-write save, a read failure other than "missing" must be logged, and every write must
 * be atomic (temp file in the same directory + rename) so a crash cannot leave a torn file.
 *
 * Real files under a per-test MUONROI_CLI_HOME; only `renameSync` is wrapped so a test can make it
 * fail. Every other `fs` call goes to the real implementation.
 */

import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  renames: [] as Array<[string, string]>,
  failRename: undefined as Error | undefined,
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      hooks.renames.push([String(from), String(to)]);
      if (hooks.failRename) throw hooks.failRename;
      actual.renameSync(from, to);
    },
  };
});

import { logger } from "../logger.js";
import { loadProjectSettings, loadUserSettings, saveProjectSettings, saveUserSettings } from "../settings.js";

// Fixture content only: a custom provider, an MCP server and role models the user configured by hand.
const ORIGINAL_SETTINGS = {
  defaultModel: "acme/acme-large",
  customProviders: { acme: { protocol: "openai", baseURL: "http://127.0.0.1:9/v1", models: ["acme-large"] } },
  mcp: { servers: [{ id: "docs", label: "docs", enabled: true, transport: "stdio", command: "docs-mcp" }] },
  roleModels: { verify: "acme/acme-large" },
  disabledProviders: ["openai"],
};
// A hand edit left a trailing comma: valid-looking, unparseable.
const CORRUPT_TEXT = `${JSON.stringify(ORIGINAL_SETTINGS, null, 2).replace(/\n}$/, ",\n}")}`;

let tmpRoot: string;
let cliHome: string;
let userSettingsPath: string;

beforeEach(() => {
  tmpRoot = nodeFs.mkdtempSync(path.join(os.tmpdir(), "sws-settings-"));
  cliHome = path.join(tmpRoot, ".muonroi-cli");
  nodeFs.mkdirSync(cliHome, { recursive: true });
  vi.stubEnv("MUONROI_CLI_HOME", cliHome);
  userSettingsPath = path.join(cliHome, "user-settings.json");
  hooks.renames.length = 0;
  hooks.failRename = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  hooks.failRename = undefined;
  nodeFs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("save refuses to overwrite a settings file it could not parse", () => {
  it("saveUserSettings throws naming the path and leaves the corrupt file byte-identical", () => {
    nodeFs.writeFileSync(userSettingsPath, CORRUPT_TEXT);
    vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(() => saveUserSettings({ defaultModel: "acme/acme-small" })).toThrow(userSettingsPath);
    expect(nodeFs.readFileSync(userSettingsPath, "utf-8")).toBe(CORRUPT_TEXT);
  });

  it("loadUserSettings keeps returning {} for read callers of a corrupt file", () => {
    nodeFs.writeFileSync(userSettingsPath, CORRUPT_TEXT);
    vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(loadUserSettings()).toEqual({});
  });

  it("saveProjectSettings throws naming the path and leaves the corrupt file byte-identical", () => {
    const cwd = path.join(tmpRoot, "project");
    const projectPath = path.join(cwd, ".muonroi-cli", "settings.json");
    nodeFs.mkdirSync(path.dirname(projectPath), { recursive: true });
    nodeFs.writeFileSync(projectPath, '{ "model": ');
    vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(() => saveProjectSettings({ stateDir: "plans" }, cwd)).toThrow(projectPath);
    expect(nodeFs.readFileSync(projectPath, "utf-8")).toBe('{ "model": ');
    expect(loadProjectSettings(cwd)).toEqual({});
  });

  it("a missing file is still created by the first save", () => {
    saveUserSettings({ disabledModels: ["acme/acme-small"] });
    expect(JSON.parse(nodeFs.readFileSync(userSettingsPath, "utf-8"))).toEqual({ disabledModels: ["acme/acme-small"] });
  });
});

describe("read failures other than a missing file are logged", () => {
  it("an unreadable path (a directory) logs the path and the error message", () => {
    nodeFs.mkdirSync(userSettingsPath);
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(loadUserSettings()).toEqual({});

    const messages = errorSpy.mock.calls.map((call) => String(call[1]));
    const hit = messages.find((m) => m.includes(userSettingsPath));
    expect(hit, `logger.error calls: ${JSON.stringify(messages)}`).toBeDefined();
    expect(hit).toMatch(/EISDIR|illegal operation on a directory/i);
  });

  it("unparseable JSON logs the path and the parse error", () => {
    nodeFs.writeFileSync(userSettingsPath, CORRUPT_TEXT);
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    loadUserSettings();

    const messages = errorSpy.mock.calls.map((call) => String(call[1]));
    const hit = messages.find((m) => m.includes(userSettingsPath));
    expect(hit, `logger.error calls: ${JSON.stringify(messages)}`).toBeDefined();
    expect(hit).toMatch(/JSON/);
  });

  it("a missing file is quiet", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(loadUserSettings()).toEqual({});
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("writes are atomic", () => {
  const strayTemps = () =>
    nodeFs
      .readdirSync(cliHome)
      .filter((name) => name !== "user-settings.json" && name.startsWith("user-settings.json"));

  it("writes through a temp file in the same directory, renamed over the target, none left behind", () => {
    nodeFs.writeFileSync(userSettingsPath, JSON.stringify(ORIGINAL_SETTINGS));

    saveUserSettings({ disabledModels: ["acme/acme-small"] });

    const toTarget = hooks.renames.filter(([, to]) => path.resolve(to) === path.resolve(userSettingsPath));
    expect(toTarget).toHaveLength(1);
    expect(path.dirname(path.resolve(toTarget[0][0]))).toBe(path.dirname(path.resolve(userSettingsPath)));
    expect(strayTemps()).toEqual([]);
    const saved = JSON.parse(nodeFs.readFileSync(userSettingsPath, "utf-8"));
    expect(saved.customProviders).toEqual(ORIGINAL_SETTINGS.customProviders);
    expect(saved.disabledModels).toEqual(["acme/acme-small"]);
  });

  it.skipIf(process.platform === "win32")("the final file is mode 0o600 even when it was wider before", () => {
    nodeFs.writeFileSync(userSettingsPath, JSON.stringify(ORIGINAL_SETTINGS), { mode: 0o644 });
    nodeFs.chmodSync(userSettingsPath, 0o644);

    saveUserSettings({ disabledModels: [] });

    expect(nodeFs.statSync(userSettingsPath).mode & 0o777).toBe(0o600);
  });

  it("a failed rename leaves the original intact, removes the temp file and rethrows", () => {
    const originalText = JSON.stringify(ORIGINAL_SETTINGS, null, 2);
    nodeFs.writeFileSync(userSettingsPath, originalText);
    const failure = Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
    hooks.failRename = failure;
    vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(() => saveUserSettings({ disabledModels: ["acme/acme-small"] })).toThrow(failure);

    expect(hooks.renames.length).toBeGreaterThan(0);
    expect(nodeFs.readFileSync(userSettingsPath, "utf-8")).toBe(originalText);
    expect(strayTemps()).toEqual([]);
  });
});
