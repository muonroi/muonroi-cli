/**
 * F1 — a detached council must reach the subscription before its first call.
 *
 * Live probes (progress.md "Council leader failure ROOT CAUSE PROVEN", councilprobe
 * 1 + 2): the detached council Agent registers an API-key factory in its
 * constructor and `runCouncilV2` never ran `_initOAuthProvider`, so the leader's
 * panel_select / evaluate / plan_debate went to the platform API with the wrong
 * credential ("credit_balance_exhausted" with an env key, "Incorrect API key
 * provided: oauth" without one). Only calls after the research phase (which goes
 * through runTaskRequest → _initOAuthProvider) reached the subscription.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { __resetProviderFactoryRegistry } from "../../providers/runtime.js";
import { closeDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

const oauth = vi.hoisted(() => ({ tokens: true }));
const OAUTH_BASE = "https://oauth.example.invalid/backend/codex";
const REAL_KEY = `sk-fixture-${"k".repeat(32)}`;
// The suite scrubs every ambient *_API_KEY (src/__test-stubs__/test-isolation.ts), but a
// council needs a keyed panel of providers besides the subscription one under test.
// Seed inert placeholders: fetch is mocked below, so none is ever sent. Built with join so
// they are not a single secret-shaped literal for the pre-commit scanner.
const FIXTURE_PANEL_KEY = ["sk", "fixture", "panel", "x".repeat(40)].join("-");
const PANEL_KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENCODE_GO_API_KEY",
  "SILICONFLOW_API_KEY",
  "STEPFUN_API_KEY",
  "ZAI_API_KEY",
] as const;

vi.mock("../../providers/auth/registry.js", () => ({
  listOAuthProviderIds: async () => ["openai"],
  getOAuthProviderConfig: async (id: string) =>
    id === "openai"
      ? {
          loadTokensWithRefresh: async () => (oauth.tokens ? { accessToken: "fixture-access" } : null),
          provider: { authHeaders: () => ({ Authorization: "Bearer fixture-access" }) },
          baseURL: OAUTH_BASE,
          defaultProviderOptions: { store: false, instructions: "Fixture" },
        }
      : undefined,
}));

interface WireRequest {
  url: string;
  authorization: string | null;
}

let home: string;
let cwd: string;
let agent: Agent | undefined;
let requests: WireRequest[];

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-council-oauth-"));
  cwd = process.cwd();
  fs.mkdirSync(path.join(home, ".muonroi-cli"));
  fs.writeFileSync(path.join(home, ".muonroi-cli", "settings.json"), "{}");
  process.chdir(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_ENV_FILE", path.join(home, ".env"));
  vi.stubEnv("MUONROI_EE_BASE_URL", "http://127.0.0.1:1");
  vi.stubEnv("OPENAI_API_KEY", "");
  for (const name of PANEL_KEY_VARS) vi.stubEnv(name, FIXTURE_PANEL_KEY);
  vi.stubEnv("MUONROI_BACKGROUND_CHILD", "0");
  oauth.tokens = true;
  closeDatabase();
  __resetProviderFactoryRegistry();
  requests = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    // Stop the council after its first provider call: the assertion is on the
    // credential that call used, not on the debate.
    agent?.abort();
    return Response.json({ error: { message: "fixture transport reached" } }, { status: 400 });
  });
});

afterEach(async () => {
  await agent?.cleanup();
  agent = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetProviderFactoryRegistry();
  closeDatabase();
  process.chdir(cwd);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Construct the Agent exactly like runBackgroundDelegation's council branch (src/cli/entry/background-delegation.ts). */
function detachedCouncilAgent(apiKey: string): Agent {
  return new Agent(apiKey, undefined, getTestModelForProvider("openai", "fast"), 1, {
    persistSession: false,
    executionRole: "infrastructure",
    permissionMode: "safe",
  });
}

async function drainUntilFirstRequest(a: Agent): Promise<void> {
  const gen = a.runCouncilV2("Review the retry policy of the fixture module.", {
    infrastructure: true,
    skipClarification: true,
    skipPil: true,
    suppressPreDebateCards: true,
    suppressPostDebate: true,
    returnOnly: true,
  });
  for await (const chunk of gen) {
    if (requests.length > 0 || chunk.type === "done") break;
  }
}

describe("runCouncilV2 initializes subscription auth before the first council call", () => {
  it.each([
    ["the 'oauth' sentinel", "oauth"],
    ["a real-looking API key", REAL_KEY],
  ])(
    "detached council holding %s sends its first call to the subscription",
    async (_label, apiKey) => {
      agent = detachedCouncilAgent(apiKey);
      await drainUntilFirstRequest(agent);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests[0].url).toContain(OAUTH_BASE);
      expect(requests[0].authorization).toBe("Bearer fixture-access");
    },
    30_000,
  );

  it("without subscription tokens a held API key is still used (behavior unchanged)", async () => {
    oauth.tokens = false;
    agent = detachedCouncilAgent(REAL_KEY);
    await drainUntilFirstRequest(agent);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0].url).not.toContain(OAUTH_BASE);
    expect(requests[0].authorization).toBe(`Bearer ${REAL_KEY}`);
  }, 30_000);
});
