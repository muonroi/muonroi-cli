/**
 * Plan-revalidation dispatch goldens for refusals no other suite reached at ea88e309 (gap G5 in
 * docs/superpowers/plans/2026-12-20-delegations-split.md) and the B4 probe. Setup mirrors
 * async-flow-plan-review.test.ts. Landed before the split moved any code; never edited afterwards.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "child_process";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leader from "../../council/leader.js";
import { loadCatalog } from "../../models/registry.js";
import { closeDatabase } from "../../storage/db.js";
import { BashTool } from "../../tools/bash.js";
import { createBuiltinTools } from "../../tools/registry.js";
import { ensurePlanningWorkspace } from "../../workflow/config-bridge.js";
import { planningArtifact } from "../../workflow/paths.js";
import { completeDelegation, DelegationManager, failDelegation, loadDelegation } from "../delegations.js";
import { filterExecutionTools } from "../orchestration-policy.js";

vi.mock("child_process", async (original) => {
  const actual = await original<typeof import("child_process")>();
  return {
    ...actual,
    spawn: vi.fn((...args: Parameters<typeof actual.spawn>) =>
      (args[1] as string[])?.includes("--background-task-file")
        ? Object.assign(new EventEmitter(), { pid: process.pid, unref() {} })
        : actual.spawn(...args),
    ),
  };
});

let home: string, cwd: string, bash: BashTool, manager: DelegationManager;
const options = {
  model: "fixture-model",
  sandboxMode: "off" as const,
  permissionMode: "safe" as const,
  maxToolRounds: 3,
  maxTokens: 2048,
};
const context = { toolCallId: "fixture-revalidation-golden", messages: [] };
const verdict = (value: string) =>
  `\`\`\`council-verdict\n${JSON.stringify({ verdict: value, concerns: ["Check the scoped fixture"], evidence: ["PLAN.md exact review input"] })}\n\`\`\``;
const jobPath = (index = 0) => {
  const call = vi.mocked(spawn).mock.calls.filter((c) => (c[1] as string[])?.includes("--background-task-file"))[
    index
  ]!;
  const args = call[1] as string[];
  return args[args.indexOf("--background-task-file") + 1]!;
};
function root(model = options.model) {
  const native = createBuiltinTools(bash, "agent", {
    modelId: model,
    executionRole: "orchestrator",
    depthTier: "heavy",
    planReviewBudget: { used: 2, max: 3, stopRequested: false } as never,
    runDebate: vi.fn(async () => {
      throw new Error("ROOT_MUST_NOT_AWAIT_INLINE_COUNCIL");
    }),
    startPlanReview: (request, signal) => manager.startPlanReview(request, { ...options, model }, signal),
    readPlanReview: (input) => manager.readPlanReview(input),
  });
  return filterExecutionTools(native, native, "orchestrator");
}
async function council(model = options.model) {
  const tools = root(model);
  await tools.flow_plan_review!.execute!({}, context);
  await completeDelegation(jobPath(), verdict("revise"));
  const source = await loadDelegation(jobPath());
  await manager.read(source.id);
  expect((await manager.readToolArtifact(source.id, "report:findings.json", source.resultVersion)).success).toBe(true);
  const input = {
    action: "revalidate",
    jobId: source.id,
    resultVersion: source.resultVersion,
    reason: "Independently verify the amended acceptance condition",
  };
  const run = async (extra: Record<string, unknown> = {}) =>
    JSON.parse((await tools.flow_plan_review!.execute!({ ...input, ...extra }, context)) as string);
  return { source, run };
}

beforeAll(async () => {
  await loadCatalog();
});
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dl-revalidation-golden-"));
  cwd = join(home, "workspace");
  mkdirSync(join(cwd, ".planning"), { recursive: true });
  vi.stubEnv("MUONROI_FLOW_NATIVE", "1");
  vi.stubEnv("MUONROI_BACKGROUND_CHILD", "0");
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_FLOW_PLAN_REVIEW_ON_EXHAUSTION", "stop");
  ensurePlanningWorkspace(cwd, "fixture-model");
  writeFileSync(
    planningArtifact(cwd, "PLAN.md"),
    "# Bounded plan\n1. Inspect src/scoped.ts\n2. Run the fixture\n## Acceptance\n- Preserve unrelated files\n",
  );
  bash = new BashTool(cwd);
  manager = new DelegationManager(
    () => cwd,
    () => "owner",
  );
  vi.spyOn(leader, "resolvePlanCouncilLeader").mockResolvedValue({ modelId: "fixture-leader" });
  vi.mocked(spawn).mockClear();
});
afterEach(async () => {
  await bash.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDatabase();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("G5 plan revalidation dispatch refusals", () => {
  it("refuses a revalidation whose plan and source inputs are unchanged", async () => {
    const { run } = await council();
    const refused = await run();
    expect(refused).toMatchObject({ ok: false, code: "plan_revalidation_refused" });
    expect(refused.message).toContain(
      "plan_revalidation_refused: Inputs are unchanged; independently adjudicate and complete the original bound review.",
    );
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it("refuses the same explicit model again after the provider rejected it before work (legacy text record)", async () => {
    const { run } = await council("gpt-6-astra");
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Amended plan\n1. Check scoped fixture\n");
    expect((await run({ modelId: "gpt-5.4" })).ok).toBe(true);
    const unsupported =
      "Task failed: HTTP 400: The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account.";
    await failDelegation(jobPath(1), unsupported, unsupported);
    // A legacy job: the rejection lives only in its error text, not in the cross-session store.
    rmSync(join(home, "model-rejections.json"), { force: true });
    const refused = await run({ modelId: "gpt-5.4" });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain(
      "plan_revalidation_refused: Provider rejected this model before work. Retry once with a different supported modelId from worker_models on main's provider.",
    );
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2);
  });
});

describe("B4 probe: plan state is written before the attempt checks refuse", () => {
  it("an exhausted revalidation request still marks the plan unverified and rewinds the phase (current behaviour)", async () => {
    const { run } = await council();
    writeFileSync(planningArtifact(cwd, "PLAN.md"), "# Amended plan\n1. Check scoped fixture\n");
    expect((await run()).ok).toBe(true);
    await failDelegation(jobPath(1), "Fixture worker output limit");
    const state = planningArtifact(cwd, "STATE.md");
    const marked = readFileSync(state, "utf8")
      .replace(/\| Plan Verified \| \w+ \|/, "| Plan Verified | yes |")
      .replace(/\| Phase \| \w+ \|/, "| Phase | execute |");
    expect(marked).toContain("| Plan Verified | yes |");
    expect(marked).toContain("| Phase | execute |");
    writeFileSync(state, marked);
    const refused = await run();
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("plan_revalidation_exhausted");
    const after = readFileSync(state, "utf8");
    expect(after).toContain("| Plan Verified | no |");
    expect(after).toContain("| Phase | plan |");
  });
});
