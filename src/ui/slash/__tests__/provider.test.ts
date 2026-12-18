import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserSettings } from "../../../utils/settings.js";
import { loadUserSettings, saveUserSettings } from "../../../utils/settings.js";
import { handleProviderSlash } from "../provider.js";
import type { SlashContext } from "../registry.js";

const SECRET_LOOKING = "sk-typed-into-the-slash-line-0123456789";

let original: UserSettings["customProviders"];

function ctx(over: Partial<SlashContext> = {}): SlashContext {
  return { cwd: process.cwd(), tenantId: "local", defaultProvider: "x", defaultModel: "y", ...over };
}

function run(line: string, c: SlashContext) {
  const argsText = line.replace(/^\/provider\s*/, "");
  return handleProviderSlash(argsText ? argsText.split(/\s+/) : [], { ...c, argsText });
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  original = loadUserSettings().customProviders;
  saveUserSettings({ customProviders: {} });
});

afterEach(() => {
  saveUserSettings({ customProviders: original });
  vi.restoreAllMocks();
});

describe("/provider add", () => {
  it("opens the hidden key prompt with the draft and never asks for the key on the line", async () => {
    const open = vi.fn();
    const out = await run(
      "/provider add kimi openai-chat https://api.example.test/v1",
      ctx({ openCustomProviderKeyPrompt: open }),
    );
    expect(open).toHaveBeenCalledWith({
      name: "kimi",
      protocol: "openai-chat",
      baseURL: "https://api.example.test/v1",
      models: "discover",
    });
    expect(out).toContain("KIMI_API_KEY");
    expect(out).toMatch(/hidden/i);
  });

  it("parses --models into a list", async () => {
    const open = vi.fn();
    await run(
      "/provider add kimi openai-chat https://api.example.test/v1 --models kimi-k2,kimi-k1",
      ctx({ openCustomProviderKeyPrompt: open }),
    );
    expect(open.mock.calls[0][0].models).toEqual(["kimi-k2", "kimi-k1"]);
  });

  it("refuses an extra argument without echoing it (a key typed on the line is never used or shown)", async () => {
    const open = vi.fn();
    const out = await run(
      `/provider add kimi openai-chat https://api.example.test/v1 ${SECRET_LOOKING}`,
      ctx({ openCustomProviderKeyPrompt: open }),
    );
    expect(open).not.toHaveBeenCalled();
    expect(out).not.toContain(SECRET_LOOKING);
    expect(out).toMatch(/never typed on the command line/);
    expect(loadUserSettings().customProviders?.kimi).toBeUndefined();
  });

  it("validates before asking for the key: anthropic without /v1 is refused with the hint", async () => {
    const open = vi.fn();
    const out = await run(
      "/provider add claudeish anthropic https://gw.example.test/anthropic",
      ctx({ openCustomProviderKeyPrompt: open }),
    );
    expect(open).not.toHaveBeenCalled();
    expect(out).toMatch(/must end with \/v1/);
  });

  it("without the TUI prompt, prints the CLI command instead of inventing another secret input", async () => {
    const out = await run("/provider add kimi openai-chat https://api.example.test/v1", ctx());
    expect(out).toContain("muonroi-cli provider add kimi --protocol openai-chat --url https://api.example.test/v1");
  });

  it("prints usage when arguments are missing", async () => {
    expect(await run("/provider add kimi", ctx())).toMatch(/Usage: \/provider add <name> <protocol> <baseURL>/);
  });
});

describe("/provider list and remove", () => {
  it("lists configured providers (default subcommand)", async () => {
    saveUserSettings({
      customProviders: {
        kimi: {
          protocol: "openai-chat",
          baseURL: "https://api.example.test/v1",
          apiKeyEnv: "KIMI_API_KEY",
          models: ["kimi-k2"],
        },
      },
    });
    for (const line of ["/provider", "/provider list"]) {
      const out = await run(line, ctx());
      expect(out).toContain("Custom providers: kimi");
      expect(out).toContain("kimi-k2");
    }
  });

  it("removes a provider and refreshes the picker", async () => {
    saveUserSettings({
      customProviders: {
        kimi: {
          protocol: "openai-chat",
          baseURL: "https://api.example.test/v1",
          apiKeyEnv: "KIMI_API_KEY",
          models: ["kimi-k2"],
        },
      },
    });
    const refreshProviders = vi.fn();
    const out = await run("/provider remove kimi", ctx({ refreshProviders }));
    expect(out).toMatch(/Removed custom provider 'kimi'/);
    expect(loadUserSettings().customProviders?.kimi).toBeUndefined();
    expect(refreshProviders).toHaveBeenCalled();
  });

  it("moves the live session off a model of the removed provider and says so", async () => {
    saveUserSettings({
      customProviders: {
        kimi: {
          protocol: "openai-chat",
          baseURL: "https://api.example.test/v1",
          apiKeyEnv: "KIMI_API_KEY",
          models: ["kimi-k2"],
        },
      },
    });
    const leaveRemovedProvider = vi.fn().mockReturnValue({ from: "kimi/kimi-k2", to: "fallback-model" });
    const out = await run("/provider remove kimi", ctx({ leaveRemovedProvider }));
    expect(leaveRemovedProvider).toHaveBeenCalledWith("kimi");
    expect(out).toContain("This session ran kimi/kimi-k2; it now uses fallback-model.");
  });

  it("refuses while a sub-agent uses its model and names the sub-agent", async () => {
    const prevAgents = loadUserSettings().subAgents;
    saveUserSettings({
      customProviders: {
        kimi: {
          protocol: "openai-chat",
          baseURL: "https://api.example.test/v1",
          apiKeyEnv: "KIMI_API_KEY",
          models: ["kimi-k2"],
        },
      },
      subAgents: [{ name: "reviewer", model: "kimi/kimi-k2", instruction: "review" }],
    });
    try {
      const refreshProviders = vi.fn();
      const out = await run("/provider remove kimi", ctx({ refreshProviders }));
      expect(out).toMatch(/sub-agent\(s\) 'reviewer'.*Change their model or delete them first/);
      expect(loadUserSettings().customProviders?.kimi).toBeDefined();
      expect(refreshProviders).not.toHaveBeenCalled();
    } finally {
      saveUserSettings({ subAgents: prevAgents ?? [] });
    }
  });

  it("reports an unknown name", async () => {
    expect(await run("/provider remove nope", ctx())).toMatch(/No custom provider named 'nope'/);
  });
});
