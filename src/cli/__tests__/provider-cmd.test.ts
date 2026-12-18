import { beforeEach, describe, expect, it, vi } from "vitest";

const addCustomProvider = vi.fn();
const removeCustomProvider = vi.fn();
const validateNewCustomProvider = vi.fn();

vi.mock("../../providers/custom/manage.js", () => ({
  addCustomProvider,
  removeCustomProvider,
  validateNewCustomProvider,
  deriveApiKeyEnv: (name: string) => `${name.toUpperCase()}_API_KEY`,
  describeCustomProviders: () => "Custom providers: kimi",
  describeRemoval: (name: string, r: { keyCleared: boolean }) => `Removed '${name}' keyCleared=${r.keyCleared}`,
}));

const { runProviderAdd, runProviderList, runProviderRemove } = await import("../provider.js");

const KEY = "sk-cli-typed-key-0123456789abcdef";

let out: string[];
let err: string[];
const io = {
  log: (m: string) => void out.push(m),
  error: (m: string) => void err.push(m),
};

beforeEach(() => {
  out = [];
  err = [];
  addCustomProvider.mockReset();
  removeCustomProvider.mockReset();
  validateNewCustomProvider.mockReset();
});

describe("muonroi-cli provider add", () => {
  it("validates, prompts hidden, adds, and prints only a masked key", async () => {
    addCustomProvider.mockResolvedValue({
      name: "kimi",
      protocol: "openai-chat",
      baseURL: "https://api.example.test/v1",
      apiKeyEnv: "KIMI_API_KEY",
      models: "discover",
    });
    const prompt = vi.fn().mockResolvedValue(KEY);
    const code = await runProviderAdd(
      "kimi",
      { protocol: "openai-chat", url: "https://api.example.test/v1", models: "a,b" },
      { prompt, ...io },
    );
    expect(code).toBe(0);
    expect(prompt.mock.calls[0][0]).toMatch(/hidden/);
    expect(addCustomProvider).toHaveBeenCalledWith({
      name: "kimi",
      protocol: "openai-chat",
      baseURL: "https://api.example.test/v1",
      models: ["a", "b"],
      apiKey: KEY,
    });
    const printed = [...out, ...err].join("\n");
    expect(printed).toContain("KIMI_API_KEY");
    expect(printed).not.toContain(KEY);
  });

  it("loads the official catalog before validating, so a name colliding with official ids is refused", async () => {
    const order: string[] = [];
    const loadCatalog = vi.fn(async () => void order.push("catalog"));
    validateNewCustomProvider.mockImplementation(() => {
      order.push("validate");
      throw new Error('name collides with the official catalog\'s "opencode/..." model ids');
    });
    const prompt = vi.fn();
    const code = await runProviderAdd(
      "opencode",
      { protocol: "openai-chat", url: "https://x.test/v1" },
      { prompt, loadCatalog, ...io },
    );
    expect(code).toBe(1);
    expect(order).toEqual(["catalog", "validate"]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("refuses before prompting when validation fails", async () => {
    validateNewCustomProvider.mockImplementation(() => {
      throw new Error("anthropic protocol baseURL must end with /v1");
    });
    const prompt = vi.fn();
    const code = await runProviderAdd("c", { protocol: "anthropic", url: "https://x" }, { prompt, ...io });
    expect(code).toBe(1);
    expect(prompt).not.toHaveBeenCalled();
    expect(err.join("\n")).toMatch(/\/v1/);
  });

  it("reports a failed probe and exits non-zero", async () => {
    addCustomProvider.mockRejectedValue(new Error("Custom provider 'kimi' probe failed: HTTP 401: bad key"));
    const code = await runProviderAdd(
      "kimi",
      { protocol: "openai-chat", url: "https://api.example.test/v1" },
      { prompt: vi.fn().mockResolvedValue(KEY), ...io },
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/probe failed/);
  });

  it("aborts on an empty key", async () => {
    const code = await runProviderAdd(
      "kimi",
      { protocol: "openai-chat", url: "https://api.example.test/v1" },
      { prompt: vi.fn().mockResolvedValue("  "), ...io },
    );
    expect(code).toBe(1);
    expect(addCustomProvider).not.toHaveBeenCalled();
  });
});

describe("muonroi-cli provider list/remove", () => {
  it("lists", () => {
    expect(runProviderList(io)).toBe(0);
    expect(out.join("\n")).toContain("Custom providers: kimi");
  });

  it("removes", async () => {
    removeCustomProvider.mockResolvedValue({ keyCleared: true, clearedPins: [] });
    expect(await runProviderRemove("kimi", io)).toBe(0);
    expect(removeCustomProvider).toHaveBeenCalledWith("kimi");
    expect(out.join("\n")).toContain("Removed 'kimi' keyCleared=true");
  });

  it("prints the sub-agent refusal and exits non-zero", async () => {
    removeCustomProvider.mockRejectedValue(
      new Error("Cannot remove custom provider 'kimi': sub-agent(s) 'reviewer' (model kimi/k2) use it."),
    );
    expect(await runProviderRemove("kimi", io)).toBe(1);
    expect(err.join("\n")).toContain("'reviewer'");
  });

  it("reports an unknown name", async () => {
    removeCustomProvider.mockRejectedValue(new Error("No custom provider named 'nope'"));
    expect(await runProviderRemove("nope", io)).toBe(1);
    expect(err.join("\n")).toContain("nope");
  });
});
