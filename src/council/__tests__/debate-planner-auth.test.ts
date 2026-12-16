/**
 * F1 follow-through — plan_debate must not undo the subscription init.
 *
 * planDebate's structured attempt registered `createProviderFactory(provider,
 * { apiKey })` unconditionally, replacing a registered subscription-primary
 * factory with an API-key one for every later call of that provider in the
 * process. With an env key present this is the platform-API path the council
 * probes failed on (credit_balance_exhausted).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { getTestModelForProvider } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { __resetProviderFactoryRegistry, createProviderFactoryAsync } from "../../providers/runtime.js";
import { planDebate } from "../debate-planner.js";
import type { ClarifiedSpec, CouncilLLM } from "../types.js";

const OAUTH_BASE = "https://oauth.example.invalid/backend/codex";
const REAL_KEY = `sk-fixture-${"k".repeat(32)}`;

vi.mock("../../providers/auth/registry.js", () => ({
  listOAuthProviderIds: async () => ["openai"],
  getOAuthProviderConfig: async (id: string) =>
    id === "openai"
      ? {
          loadTokensWithRefresh: async () => ({ accessToken: "fixture-access" }),
          provider: { authHeaders: () => ({ Authorization: "Bearer fixture-access" }) },
          baseURL: OAUTH_BASE,
          defaultProviderOptions: { store: false, instructions: "Fixture" },
        }
      : undefined,
}));

let home: string;
let urls: string[];

beforeAll(async () => {
  await loadCatalog();
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-planner-auth-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_ENV_FILE", path.join(home, ".env"));
  vi.stubEnv("OPENAI_API_KEY", REAL_KEY);
  __resetProviderFactoryRegistry();
  urls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    urls.push(String(input));
    return Response.json({ error: { message: "fixture transport reached" } }, { status: 400 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetProviderFactoryRegistry();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it("the structured plan attempt keeps the registered subscription factory", async () => {
  await createProviderFactoryAsync("openai", { apiKey: REAL_KEY });
  const spec: ClarifiedSpec = {
    problemStatement: "Review the retry policy",
    constraints: [],
    successCriteria: [],
    scope: "fixture",
    rawQA: [],
  } as unknown as ClarifiedSpec;
  const llm = { generate: vi.fn().mockResolvedValue("") } as unknown as CouncilLLM;
  const gen = planDebate(spec, getTestModelForProvider("openai", "fast"), llm);
  let step = await gen.next();
  while (!step.done) step = await gen.next();

  expect(urls.length).toBeGreaterThan(0);
  expect(urls[0]).toContain(OAUTH_BASE);
}, 30_000);
