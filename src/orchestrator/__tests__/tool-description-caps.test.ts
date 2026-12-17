import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import { ORCHESTRATION_TOOLS, ORCHESTRATOR_GUARDRAILS } from "../orchestration-policy.js";

const TOTAL: Record<string, number> = {
  task: 2400,
  context_load: 2000,
  flow_plan_review: 1400,
  delegate: 1400,
  ask_user: 900,
  retrieve_tool_result: 900,
  read_file: 900,
};
// Parity with the real session: tool-engine.ts passes workerModelIds (live worker inventory) when
// executionRole=orchestrator, which turns task/delegate `modelId` into an enum. That enum is the only
// catalog-dependent schema part, so the test supplies a stub inventory and allows
// total <= TOTAL[name] + ENUM_CHARS, ENUM_CHARS = sum(id.length + 3) (quotes + comma).
const STUB_MODEL_IDS = Array.from({ length: 12 }, (_, i) => `provider-model-${i}`);
const ENUM_CHARS = STUB_MODEL_IDS.reduce((n, id) => n + id.length + 3, 0);
const DESC_BIG = new Set(["task", "delegate", "context_load", "flow_plan_review"]);

describe("main tool schema caps", () => {
  it("ORCHESTRATOR_GUARDRAILS <= 1200 chars", () => {
    expect(ORCHESTRATOR_GUARDRAILS.length).toBeLessThanOrEqual(1200);
  });
  it("every ORCHESTRATION_TOOLS member stays within its caps", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tool-caps-"));
    try {
      const run = vi.fn();
      const tools = createBuiltinTools(new BashTool(cwd), "agent", {
        executionRole: "orchestrator",
        workerModelIds: STUB_MODEL_IDS,
        runTask: run,
        runDelegation: run,
      }) as Record<string, { description?: string; inputSchema?: unknown }>;
      const over: string[] = [];
      let seen = 0;
      for (const name of ORCHESTRATION_TOOLS) {
        const tool = tools[name];
        if (!tool) continue;
        seen++;
        const desc = tool.description?.length ?? 0;
        const schema = tool.inputSchema ? JSON.stringify(await asSchema(tool.inputSchema as never).jsonSchema) : "";
        const total = name.length + desc + schema.length;
        if (desc > (DESC_BIG.has(name) ? 450 : 280)) over.push(`${name} desc ${desc}`);
        if (total > (TOTAL[name] ?? 600) + (name === "task" || name === "delegate" ? ENUM_CHARS : 0))
          over.push(`${name} total ${total}`);
      }
      expect(seen).toBeGreaterThan(20);
      expect(over).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
