/**
 * F0 — `keys list` shows each API key's source and the visible notice for an
 * ambient key that the subscription-first policy ignores. Fixtures only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const oauthLoggedIn = new Set<string>();
vi.mock("../../providers/auth/registry.js", () => ({
  listOAuthProviderIds: async () => ["openai", "xai"],
  getOAuthProviderConfig: async (p: string) => ({ displayName: p }),
}));
vi.mock("../../providers/auth/token-store.js", () => ({
  loadTokens: async (p: string) =>
    oauthLoggedIn.has(p) ? { accessToken: "fixture-token", expiresAt: Date.now() + 3_600_000 } : null,
}));
vi.mock("../../chat/chat-keychain.js", () => ({
  listChatSecrets: async () => [],
  getChatSecret: async () => null,
  setChatSecret: async () => true,
}));

import { ENV_BY_PROVIDER } from "../../providers/keychain.js";
import { runKeysList } from "../keys.js";

const OPENAI_FIXTURE = "fixture-openai-key-0123456789";
const DEEPSEEK_FIXTURE = "fixture-deepseek-key-0123456789";
let dir: string;
const savedEnv = new Map<string, string | undefined>();

async function capture(): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  await runKeysList();
  return lines.join("\n");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keys-list-"));
  process.env.MUONROI_ENV_FILE = join(dir, ".env");
  for (const name of Object.values(ENV_BY_PROVIDER)) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  oauthLoggedIn.clear();
});
afterEach(() => {
  delete process.env.MUONROI_ENV_FILE;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("keys list — key sources", () => {
  it("labels an env key for a provider with no subscription login", async () => {
    process.env.DEEPSEEK_API_KEY = DEEPSEEK_FIXTURE;
    const out = await capture();
    expect(out).toMatch(/deepseek\s+\S+\s+environment/);
    expect(out).not.toContain(DEEPSEEK_FIXTURE);
  });

  it("does not list an ignored ambient key as usable and prints the opt-in notice", async () => {
    oauthLoggedIn.add("openai");
    process.env.OPENAI_API_KEY = OPENAI_FIXTURE;
    const out = await capture();
    expect(out).toContain(
      "OPENAI_API_KEY in your environment is ignored; subscription login is primary. Opt in with `muonroi-cli keys set openai`.",
    );
    expect(out).not.toMatch(/^openai\s+\S+…/m);
    expect(out).not.toContain(OPENAI_FIXTURE);
  });
});
