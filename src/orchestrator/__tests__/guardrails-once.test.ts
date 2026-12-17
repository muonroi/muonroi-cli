import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ORCHESTRATOR_GUARDRAILS, withOrchestratorContract } from "../orchestration-policy.js";
import { buildSystemPromptParts, resetStaticPrefixCache } from "../prompts.js";

const cwd = mkdtempSync(join(tmpdir(), "guardrails-once-"));
afterAll(() => {
  resetStaticPrefixCache();
  rmSync(cwd, { recursive: true, force: true });
});

const count = (s: string) => s.split(ORCHESTRATOR_GUARDRAILS).length - 1;
const build = (chitchat: boolean) => {
  resetStaticPrefixCache();
  const parts = buildSystemPromptParts(cwd, "agent", "off", null, [], undefined, "deepseek", null, {
    chitchat,
    permissionMode: "safe",
    executionRole: "orchestrator",
  });
  return `${parts.staticPrefix}${parts.dynamicSuffix}`;
};

describe("ORCHESTRATOR_GUARDRAILS assembly", () => {
  it("is in the orchestrator static prefix exactly once", () => {
    expect(count(build(false))).toBe(1);
  });
  it("withOrchestratorContract is idempotent", () => {
    const once = withOrchestratorContract(build(false), "orchestrator");
    expect(count(once)).toBe(1);
    expect(count(withOrchestratorContract(once, "orchestrator"))).toBe(1);
  });
  it("chitchat prefix omits it; the fallback appends it once", () => {
    const base = build(true);
    expect(count(base)).toBe(0);
    const system = withOrchestratorContract(base, "orchestrator");
    expect(count(system)).toBe(1);
    expect(withOrchestratorContract(system, "orchestrator")).toBe(system);
  });
});
