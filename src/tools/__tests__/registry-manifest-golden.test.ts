/**
 * Tool MANIFEST golden: the model-facing definition of every builtin tool.
 *
 * Tool definitions are part of the provider prompt-cache prefix, and the provider
 * tool array follows the ToolSet's key insertion order. Splitting registry.ts and
 * workflow-tools.ts into per-responsibility modules must not change one byte of
 * it: ordered keys, description, JSON schema, strict, toModelOutput presence.
 *
 * Regenerate ONLY for an intended tool-definition change:
 *   UPDATE_REGISTRY_MANIFEST=1 bunx vitest run src/tools/__tests__/registry-manifest-golden.test.ts
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { asSchema, type ToolSet } from "ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentMode } from "../../types/index.js";
import { registerFlowWorkflowTools } from "../../workflow/workflow-tools.js";
import { BashTool } from "../bash.js";
import { createBuiltinTools } from "../registry.js";
import type { GateCatalog } from "../run-gate.js";

// A model id the fixture treats as text-only, so the vision-proxy tools register.
const TEXT_ONLY_MODEL = "manifest-fixture-text-only";
vi.mock("../../providers/vision-proxy.js", async (original) => ({
  ...(await original<typeof import("../../providers/vision-proxy.js")>()),
  needsVisionProxy: (modelId: string) => modelId === "manifest-fixture-text-only",
}));

const FIXTURE = join(__dirname, "registry-manifest.golden.json");
const ok = async () => ({ success: true, output: "ok" });
const catalog: GateCatalog = {
  source: "manifest fixture",
  gates: [
    { id: "build-1", kind: "build", command: "bun run build" },
    { id: "test-1", kind: "test", command: "bun run test" },
  ],
};

interface ToolManifestEntry {
  name: string;
  description: unknown;
  jsonSchema: unknown;
  strict: unknown;
  toModelOutput: boolean;
}

async function manifestOf(tools: ToolSet): Promise<ToolManifestEntry[]> {
  const out: ToolManifestEntry[] = [];
  for (const [name, tool] of Object.entries(tools)) {
    const t = tool as { description?: unknown; inputSchema?: unknown; strict?: unknown; toModelOutput?: unknown };
    out.push({
      name,
      description: t.description ?? null,
      jsonSchema: t.inputSchema ? await asSchema(t.inputSchema as never).jsonSchema : null,
      strict: t.strict ?? null,
      toModelOutput: typeof t.toModelOutput === "function",
    });
  }
  return out;
}

const bash = new BashTool(os.tmpdir());
afterAll(async () => {
  await bash.cleanup();
});
beforeAll(() => {
  vi.stubEnv("MUONROI_FLOW_NATIVE", "1");
  vi.stubEnv("MUONROI_IDEAL_TOOL_ENTRY", "1");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const builtinConfigs: Array<[string, AgentMode, Parameters<typeof createBuiltinTools>[2]]> = [
  ["ask mode", "ask", undefined],
  ["agent mode", "agent", undefined],
  [
    "orchestrator with every opt",
    "agent",
    {
      executionRole: "orchestrator",
      sessionId: "manifest-fixture-session",
      modelId: TEXT_ONLY_MODEL,
      workerModelIds: ["manifest-worker-a", "manifest-worker-b"],
      hasWakePoll: true,
      councilConfigured: true,
      startCouncil: ok,
      askUser: async () => "yes",
      enterIdeal: () => undefined,
      depthTier: "heavy",
      runTask: ok,
      runDelegation: ok,
      readDelegation: ok,
      sendDelegation: ok,
      acceptDelegation: ok,
      listDelegations: ok,
      killDelegation: ok,
      consultParentSession: async () => "advice",
      readPilContext: () => ({ success: true, output: "pil" }),
    },
  ],
  [
    "scoped worker with workerMessage",
    "agent",
    {
      executionRole: "worker",
      sessionId: "manifest-fixture-session",
      writeScope: ["src/"],
      gateCatalog: catalog,
      workerMessage: ok,
      runTask: ok,
    },
  ],
  [
    "council without startCouncil, vision tools off",
    "agent",
    { councilConfigured: true, modelId: TEXT_ONLY_MODEL, includeVisionTools: false },
  ],
  ["quick non-orchestrator", "agent", { depthTier: "quick", sessionId: "manifest-fixture-session" }],
];

const flowConfigs: Array<[string, { executionRole?: "orchestrator"; depth: string }]> = [
  ["flow: orchestrator, standard", { executionRole: "orchestrator", depth: "standard" }],
  ["flow: orchestrator, quick", { executionRole: "orchestrator", depth: "quick" }],
  ["flow: non-orchestrator, standard", { depth: "standard" }],
  ["flow: non-orchestrator, quick", { depth: "quick" }],
];

async function currentManifest(): Promise<Record<string, ToolManifestEntry[]>> {
  const manifest: Record<string, ToolManifestEntry[]> = {};
  for (const [label, mode, opts] of builtinConfigs) {
    manifest[label] = await manifestOf(createBuiltinTools(bash, mode, opts));
  }
  for (const [label, opts] of flowConfigs) {
    manifest[label] = await manifestOf(
      registerFlowWorkflowTools({}, { cwd: os.tmpdir(), sessionModelId: "manifest-fixture-session-model", ...opts }),
    );
  }
  return manifest;
}

describe("builtin tool manifest golden", () => {
  it("matches the recorded model-facing tool definitions", async () => {
    const manifest = await currentManifest();
    if (process.env.UPDATE_REGISTRY_MANIFEST === "1" || !existsSync(FIXTURE)) {
      writeFileSync(FIXTURE, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    const golden = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, ToolManifestEntry[]>;
    expect(Object.keys(manifest)).toEqual(Object.keys(golden));
    for (const label of Object.keys(golden)) {
      // Ordered names first: a reorder alone breaks the provider cache prefix.
      expect(
        manifest[label]!.map((e) => e.name),
        label,
      ).toEqual(golden[label]!.map((e) => e.name));
      expect(manifest[label], label).toEqual(golden[label]);
    }
  });

  it("every config registers the tools its options promise", async () => {
    const manifest = await currentManifest();
    const names = (label: string) => manifest[label]!.map((e) => e.name);
    const orchestrator = names("orchestrator with every opt");
    for (const name of [
      "convene_council",
      "ask_user",
      "enter_ideal",
      "analyze_image",
      "worker_models",
      "task",
      "delegate",
      "flow_plan_review",
      "read_pil_context",
    ])
      expect(orchestrator, name).toContain(name);
    expect(names("scoped worker with workerMessage")).toContain("worker_message");
    expect(names("scoped worker with workerMessage")).toContain("run_gate");
    expect(names("council without startCouncil, vision tools off")).toContain("convene_council");
    expect(names("council without startCouncil, vision tools off")).not.toContain("analyze_image");
    expect(names("quick non-orchestrator")).not.toContain("flow_plan_review");
    expect(names("flow: orchestrator, quick")).toContain("flow_plan_review");
    expect(names("flow: non-orchestrator, quick")).not.toContain("flow_plan_review");
    // The task tool is the one registered with strict:false and a toModelOutput.
    const task = manifest["orchestrator with every opt"]!.find((e) => e.name === "task");
    expect(task?.strict).toBe(false);
    expect(task?.toModelOutput).toBe(true);
  });
});
