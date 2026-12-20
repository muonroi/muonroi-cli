/**
 * Bug 1 (orchestrator phase 4): an approved plan must not survive /clear into the next session.
 *
 * setPlanContext persists the approved plan and keeps it on the Agent. startNewSession used to
 * reset every session-scoped accumulator EXCEPT planContext, and carryOverPlanContext keeps the
 * held plan on a continuation phrase — so approve a plan, /clear, type "continue", and the old
 * session's plan was injected into the brand-new session's system prompt.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";
import { buildSystemPrompt } from "../prompts";
import { carryOverPlanContext } from "../turn-context-notes.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

const PLAN = "APPROVED PLAN: rename the fixture module (old-session marker 7f3a)";
let modelId: string;
let cwd: string;
let home: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  cwd = process.cwd();
  home = mkdtempSync(join(tmpdir(), "plan-clear-"));
  process.chdir(home);
  agent = new Agent("fixture-key", undefined, modelId, 5, { executionRole: "infrastructure" as never });
});

afterEach(async () => {
  await agent.cleanup();
  process.chdir(cwd);
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** The system prompt a turn would be built with, from the deps the turn reads. */
function turnSystemPrompt(deps: AnyAgent): string {
  return buildSystemPrompt(
    deps.bash.getCwd(),
    deps.mode,
    deps.bash.getSandboxMode(),
    deps.getPlanContext(),
    undefined,
    deps.bash.getSandboxSettings(),
    deps.providerId,
  );
}

describe("approved plan across /clear", () => {
  it("a continuation phrase in the new session does not bring the old session's plan back", async () => {
    const oldSession = agent.getSessionId();
    agent.setPlanContext(PLAN);
    agent.getConversationForTest().replaceAll([{ role: "user", content: "plan the rename" }]);

    agent.startNewSession();
    expect(agent.getSessionId()).not.toBe(oldSession);

    const deps = agent._buildMessageProcessorDeps();
    carryOverPlanContext(deps, "continue");
    expect(deps.getPlanContext()).toBeNull();
    expect(turnSystemPrompt(deps)).not.toContain("old-session marker 7f3a");
  });

  it("within the same session a continuation still keeps the approved plan", () => {
    agent.setPlanContext(PLAN);
    const deps = agent._buildMessageProcessorDeps();
    carryOverPlanContext(deps, "continue");
    expect(deps.getPlanContext()).toBe(PLAN);
    expect(turnSystemPrompt(deps)).toContain("old-session marker 7f3a");
  });
});
