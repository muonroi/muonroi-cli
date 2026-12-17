/**
 * F0 — `keys list` shows each API key's source and the visible notice for an
 * ambient key that the subscription-first policy ignores. Fixtures only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../chat/chat-keychain.js", () => ({
  listChatSecrets: async () => [],
  getChatSecret: async () => null,
  setChatSecret: async () => true,
}));

import { runKeysList } from "../keys.js";

const OPENAI_FIXTURE = "fixture-openai-key-0123456789";
const DEEPSEEK_FIXTURE = "fixture-deepseek-key-0123456789";
let dir: string;
const savedEnv = new Map<string, string | undefined>();
const PROVIDER_ENV_NAMES = ["OPENAI_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY", "ANTHROPIC_API_KEY"];

function login(provider: string, expiresAt: number): void {
  mkdirSync(process.env.MUONROI_AUTH_DIR as string, { recursive: true });
  writeFileSync(
    join(process.env.MUONROI_AUTH_DIR as string, `${provider}.json`),
    JSON.stringify({ accessToken: "fixture-token", refreshToken: "fixture-refresh", expiresAt }),
  );
}

async function capture(): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  await runKeysList();
  return lines.join("\n");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keys-list-"));
  process.env.MUONROI_ENV_FILE = join(dir, ".env");
  process.env.MUONROI_AUTH_DIR = join(dir, "auth");
  for (const name of PROVIDER_ENV_NAMES) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterEach(() => {
  delete process.env.MUONROI_ENV_FILE;
  delete process.env.MUONROI_AUTH_DIR;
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
    login("openai", Date.now() + 3_600_000);
    process.env.OPENAI_API_KEY = OPENAI_FIXTURE;
    const out = await capture();
    expect(out).toContain(
      "OPENAI_API_KEY in your environment is ignored; subscription login is primary. Opt in with `muonroi-cli keys set openai`.",
    );
    expect(out).not.toMatch(/^openai\s+\S+…/m);
    expect(out).not.toContain(OPENAI_FIXTURE);
  });

  it("still shows an expired subscription login, marked [EXPIRED]", async () => {
    login("openai", Date.now() - 3_600_000);
    const out = await capture();
    expect(out).toContain("[EXPIRED]");
  });
});
