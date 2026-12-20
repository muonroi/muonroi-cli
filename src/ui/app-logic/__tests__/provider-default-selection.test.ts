/**
 * Model picker "set as default provider" (Enter/D on a provider chip). Before the fix the picker chose
 * the provider's model with getModelByTier(tier, id) and no disabled filter, then saved
 * disabledProviders + defaultProvider BEFORE agent.setModel — which throws on a disabled model — so the
 * error was swallowed by OpenTUI's console.error and the settings were left half-applied.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../../models/registry.js";
import type { ProviderId } from "../../../providers/types.js";
import * as settings from "../../../utils/settings.js";
import { applyDefaultProviderSelection, pickProviderDefaultModel } from "../hooks/use-provider-actions.js";

let home: string;
let cwd: string;
const saved: Record<string, string | undefined> = {};
const settingsFile = () => path.join(home, "user-settings.json");
const writeUser = (s: Record<string, unknown>) => fs.writeFileSync(settingsFile(), JSON.stringify(s));

function providerWithModels(min: number): ProviderId {
  const counts = new Map<string, number>();
  for (const m of MODELS) if (m.provider) counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
  const hit = [...counts].find(([, n]) => n >= min);
  if (!hit) throw new Error(`fixture catalog has no provider with ${min} models`);
  return hit[0] as ProviderId;
}

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  saved.MUONROI_CLI_HOME = process.env.MUONROI_CLI_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ddm-picker-home-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ddm-picker-cwd-"));
  process.env.MUONROI_CLI_HOME = home;
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (saved.MUONROI_CLI_HOME === undefined) delete process.env.MUONROI_CLI_HOME;
  else process.env.MUONROI_CLI_HOME = saved.MUONROI_CLI_HOME;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe("pickProviderDefaultModel", () => {
  it("never selects a model listed in disabledModels", () => {
    const provider = providerWithModels(2);
    const disabled: string[] = [];
    for (;;) {
      writeUser({ disabledModels: disabled });
      const picked = pickProviderDefaultModel(provider);
      if (!picked) break;
      expect(disabled).not.toContain(picked);
      disabled.push(picked);
    }
    expect(disabled.length).toBeGreaterThanOrEqual(2);
  });

  it("still picks a model of a provider that is itself disabled (the selection re-enables it)", () => {
    const provider = providerWithModels(1);
    writeUser({ disabledProviders: [provider] });
    expect(pickProviderDefaultModel(provider)).toBeTruthy();
  });
});

describe("applyDefaultProviderSelection", () => {
  it("a failing setModel shows an error toast and leaves every setting unchanged", () => {
    const provider = providerWithModels(1);
    writeUser({ disabledProviders: [provider], defaultModel: "kept-default" });
    const before = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    const pushToast = vi.fn();
    const agent = {
      setModel: vi.fn(() => {
        throw new Error("Preferred orchestrator model is disabled.");
      }),
      getModel: vi.fn(() => "current-model"),
    };

    const applied = applyDefaultProviderSelection(provider, { agent, pushToast });

    expect(applied).toBeNull();
    expect(agent.setModel).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith("error", expect.stringContaining("is disabled"));
    // Same settings (the provider's temporary re-enable is rolled back), no project pin written.
    expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8"))).toEqual(before);
    expect(fs.existsSync(path.join(cwd, ".muonroi-cli", "settings.json"))).toBe(false);
  });

  it.each([
    "saveUserSettings",
    "saveProjectSettings",
  ] as const)("a %s failure rolls back the agent model and every saved setting, with an error toast", (failing) => {
    const provider = providerWithModels(1);
    writeUser({ disabledProviders: [provider], defaultModel: "kept-default" });
    const before = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    let current = "current-model";
    const agent = {
      setModel: vi.fn((id: string) => {
        current = id;
      }),
      getModel: vi.fn(() => current),
    };
    // Only the FIRST call of the forward path fails; rollback writes go through.
    vi.spyOn(settings, failing).mockImplementationOnce(() => {
      throw new Error(`${failing}: refusing to overwrite an unparseable settings file`);
    });
    const pushToast = vi.fn();

    const applied = applyDefaultProviderSelection(provider, { agent, pushToast });

    expect(applied).toBeNull();
    expect(current).toBe("current-model");
    expect(pushToast).toHaveBeenCalledWith("error", expect.stringContaining("unparseable"));
    expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8"))).toEqual(before);
  });

  it("a successful switch re-enables the provider and saves the default", () => {
    const provider = providerWithModels(1);
    writeUser({ disabledProviders: [provider] });
    const agent = { setModel: vi.fn(), getModel: vi.fn(() => "x") };

    const applied = applyDefaultProviderSelection(provider, { agent, pushToast: vi.fn() });

    expect(applied).toBeTruthy();
    const after = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    expect(after.disabledProviders).not.toContain(provider);
    expect(after).toMatchObject({ defaultModel: applied, defaultProvider: provider });
  });
});
