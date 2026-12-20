import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema } from "ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTestProviderFactories } from "../__test-helpers__/catalog-fixtures.js";
import { getModelInfo, loadCatalog, MODELS } from "../models/registry.js";
import { getProviderCapabilities } from "../providers/capabilities.js";
import * as keychain from "../providers/keychain.js";
import { buildTurnProviderOptions, resolveModelRuntime } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import { BashTool } from "../tools/bash.js";
import { createBuiltinTools } from "../tools/registry.js";
import * as settings from "../utils/settings.js";
import {
  hostWorkerModel,
  isWorkerModelEligible,
  selectOrchestratorModel,
  validateWorkerSelection,
  workerCostCeiling,
  workerModelInventory,
} from "./orchestration-policy.js";
import { Agent } from "./orchestrator.js";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});
afterEach(() => vi.restoreAllMocks());

describe("orchestrator runtime integration", () => {
  it("constructor defaults rank only without a preference; an explicit constructor model overrides ambient pins", async () => {
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    const disabled = vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    const seed = MODELS.find((row) => row.provider && isWorkerModelEligible(row))!;
    vi.spyOn(settings, "getCurrentModel").mockReturnValue(seed.id);
    const preference = vi.spyOn(settings, "getExplicitModelPreference").mockReturnValue(undefined);
    const expected = selectOrchestratorModel(seed.provider!).id;
    const root = new Agent("fixture-key", undefined, undefined, 1, { persistSession: false });
    try {
      expect(root.getModel()).toBe(expected);
      expect(preference).toHaveBeenCalledWith("agent");
    } finally {
      await root.cleanup();
    }
    // Explicit constructor selection overrides ambient preferences, without changing worker rules.
    disabled.mockReturnValue(false);
    preference.mockReturnValue({ modelId: "unknown-ambient-fixture", source: "env" });
    const explicit = new Agent("fixture-key", undefined, seed.id, 1, { persistSession: false });
    try {
      expect(explicit.getModel()).toBe(seed.id);
    } finally {
      await explicit.cleanup();
    }
  });
  it("a disabled ambient pin from any source falls back to an enabled model and reports it; an explicit one throws", async () => {
    // Real settings files, no settings spies: the resolver and the constructor must agree end to end.
    const home = mkdtempSync(join(tmpdir(), "ddm-orch-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "ddm-orch-cwd-"));
    const savedHome = process.env.MUONROI_CLI_HOME;
    const savedModel = process.env.MUONROI_MODEL;
    process.env.MUONROI_CLI_HOME = home;
    delete process.env.MUONROI_MODEL;
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    // A provider with two eligible rows, so disabling one leaves an enabled fallback on the same provider.
    const seed = MODELS.find(
      (row) =>
        row.provider &&
        isWorkerModelEligible(row) &&
        MODELS.some((o) => o.provider === row.provider && o.id !== row.id && isWorkerModelEligible(o)),
    )!;
    const writeUser = (extra: Record<string, unknown>) =>
      writeFileSync(
        join(home, "user-settings.json"),
        JSON.stringify({ defaultProvider: seed.provider, disabledModels: [seed.id], ...extra }),
      );
    try {
      for (const source of ["env", "project", "mode", "user"] as const) {
        writeUser(
          source === "mode" ? { modeModels: { agent: seed.id } } : source === "user" ? { defaultModel: seed.id } : {},
        );
        rmSync(join(cwd, ".muonroi-cli"), { recursive: true, force: true });
        if (source === "env") process.env.MUONROI_MODEL = seed.id;
        else delete process.env.MUONROI_MODEL;
        if (source === "project") {
          mkdirSync(join(cwd, ".muonroi-cli"));
          writeFileSync(join(cwd, ".muonroi-cli", "settings.json"), JSON.stringify({ model: seed.id }));
        }
        settings.takeSkippedModelPin();
        const root = new Agent("fixture-key", undefined, undefined, 1, { persistSession: false });
        try {
          expect(root.getModel()).not.toBe(seed.id);
          expect(settings.isModelDisabled(root.getModel())).toBe(false);
          // The fallback is the ranked pick on the provider the catalog chain lands on.
          expect(root.getModel()).toBe(selectOrchestratorModel(seed.provider!).id);
          expect(settings.takeSkippedModelPin()).toEqual({ modelId: seed.id, source, reason: "model-disabled" });
        } finally {
          await root.cleanup();
        }
      }
      delete process.env.MUONROI_MODEL;
      writeUser({});
      expect(() => new Agent("fixture-key", undefined, seed.id, 1, { persistSession: false })).toThrow(
        `Preferred orchestrator model "${seed.id}" is disabled`,
      );
    } finally {
      if (savedHome === undefined) delete process.env.MUONROI_CLI_HOME;
      else process.env.MUONROI_CLI_HOME = savedHome;
      if (savedModel === undefined) delete process.env.MUONROI_MODEL;
      else process.env.MUONROI_MODEL = savedModel;
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it("explicit ideal forceCouncil deterministically launches durable advice while main only coordinates", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    const low = MODELS.find((row) => row.provider && row.supportsClientTools !== false)!;
    const root = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false });
    const start = vi.spyOn(root, "startCouncil").mockResolvedValue({ success: true, output: "jobId=forced-council" });
    const process = vi.spyOn(root, "processMessage").mockImplementation(async function* () {
      yield { type: "content", content: "Main coordinates bounded workers" };
    });
    try {
      const chunks = [];
      for await (const chunk of root.runProductLoopV1({
        subcommand: "start",
        idea: "Explicit user goal",
        flags: { forceCouncil: true, doneThreshold: 90 },
      }))
        chunks.push(chunk);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ topic: "Explicit user goal" }));
      expect(process.mock.calls[0]![0]).toContain("jobId=forced-council");
      expect(chunks[0]!.content).toContain("jobId=forced-council");
      expect(root.getExecutionRole()).toBe("orchestrator");
    } finally {
      await root.cleanup();
    }
  });

  it("refuses background council before spawn when the shared worker/council capacity is full", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    const low = MODELS.find((row) => row.provider && row.supportsClientTools !== false)!;
    const root = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false });
    const internal = root as any;
    vi.spyOn(internal, "parallelDelegationRefusal").mockResolvedValue("Background worker/council capacity is full");
    const spawn = vi
      .spyOn(internal.delegations, "startCouncil")
      .mockResolvedValue({ success: true, output: "Unexpected launch" });
    try {
      const result = await root.startCouncil({
        topic: "Topic",
        reason: "Reason",
        context: "",
        outputContract: "Advice",
      });
      expect(result.success).toBe(false);
      expect(result.output).toContain("capacity is full");
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await root.cleanup();
    }
  });

  it("root slash council yields a background receipt without entering the debate", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    const low = MODELS.find((row) => row.provider && row.supportsClientTools !== false)!;
    const root = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false });
    const start = vi.spyOn(root, "startCouncil").mockResolvedValue({ success: true, output: "jobId=durable-council" });
    try {
      const chunks = [];
      for await (const chunk of root.runCouncilV2("Explicit topic")) chunks.push(chunk);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ topic: "Explicit topic", context: "" }));
      expect(chunks.map((c) => c.type)).toEqual(["content", "done"]);
      expect(chunks[0]!.content).toContain("jobId=durable-council");
    } finally {
      await root.cleanup();
    }
  });
  it("headless root foreground task uses a durable launch and host wait, while background stays immediate", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    const low = MODELS.find((row) => row.provider && row.supportsClientTools !== false)!;
    const root = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false });
    const internal = root as any;
    const dispatch = vi
      .spyOn(internal, "runDelegation")
      .mockResolvedValue({ success: true, output: "Started", delegation: { id: "durable-worker" } });
    const wait = vi
      .spyOn(internal.delegations, "waitResult")
      .mockResolvedValue({ success: true, output: "jobId=durable-worker\nresultVersion=current\nverified output" });
    try {
      const request = {
        agent: "general",
        modelId: low.id,
        description: "Scope",
        prompt: "Brief",
        writeScope: ["src/"],
      };
      expect((await internal.runTask(request)).output).toContain("resultVersion=current");
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining(request), undefined, true);
      expect(wait).toHaveBeenCalledWith("durable-worker", undefined);
      wait.mockClear();
      expect((await internal.runTask({ ...request, background: true })).output).toBe("Started");
      expect(wait).not.toHaveBeenCalled();
    } finally {
      await root.cleanup();
    }
  });

  it("honors explicit root models on constructor/model changes and ranks provider-only switches while workers keep exact selection", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    const low = MODELS.find((row) => row.provider && row.tier === "fast" && row.supportsClientTools !== false)!;
    const preference = vi.spyOn(settings, "getExplicitModelPreference").mockReturnValue(undefined);
    const root = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false });
    const worker = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false, executionRole: "worker" });
    try {
      const expected = low.id;
      expect(root.getModel()).toBe(expected);
      expect(root.getExecutionRole()).toBe("orchestrator");
      expect(worker.getModel()).toBe(low.id);
      expect(() => root.setModel("gpt-unknown-fixture-prefix")).toThrow("Unknown orchestrator model");
      expect(root.getModel()).toBe(expected);
      root.setModel(low.id);
      root.setMode("ask");
      expect(root.getModel()).toBe(expected);
      const other = MODELS.find(
        (row) => row.provider !== low.provider && row.provider && row.supportsClientTools !== false,
      )!;
      root.setProviderAndKey(other.provider as ProviderId, "other-fixture-key");
      expect(root.getModel()).toBe(selectOrchestratorModel(other.provider!).id);
      expect(root.getProviderId()).toBe(other.provider);
    } finally {
      await root.cleanup();
      await worker.cleanup();
    }
  });

  it("main defaults high, saved effort wins, and explicit worker effort survives per-turn composition", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    const saved = vi.spyOn(settings, "getReasoningEffortForModel").mockReturnValue(undefined);
    const selected = MODELS.find(
      (row) =>
        row.reasoning && row.supportsReasoningEffort !== false && row.provider && row.supportsClientTools !== false,
    )!;
    const root = new Agent("fixture-key", undefined, selected.id, 1, { persistSession: false });
    try {
      expect(root.getReasoningEffort()).toBe("high");
      saved.mockReturnValue("low");
      expect(root.getReasoningEffort()).toBe("low");
      const runtime = resolveModelRuntime(selected.id, { reasoningEffort: "high", stage: "subagent" });
      expect(runtime.reasoningEffort).toBe("high");
      const expected = getProviderCapabilities(selected.provider as ProviderId).buildProviderOptions({
        model: selected,
        reasoningEffort: "high",
        sessionId: "fixture",
      });
      expect(buildTurnProviderOptions(runtime, { sessionId: "fixture" })).toMatchObject(expected ?? {});
    } finally {
      await root.cleanup();
    }
  });

  it("validates explicit worker choice and credentials without substituting defaults", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    vi.spyOn(keychain, "getConfiguredProviders").mockResolvedValue([]);
    const chosen = MODELS.find((row) => row.provider && row.supportsClientTools !== false && row.contextWindow > 0)!;
    const request = { agent: "general", description: "Bounded work", prompt: "Inspect assigned scope", writeScope: [] };
    await expect(validateWorkerSelection(request)).rejects.toThrow("worker_model_required");
    await expect(validateWorkerSelection({ ...request, modelId: chosen.id })).rejects.toThrow(
      "worker_provider_unconfigured",
    );
    expect(
      (await validateWorkerSelection({ ...request, modelId: chosen.id }, chosen.provider as ProviderId)).modelId,
    ).toBe(chosen.id);
    await expect(
      validateWorkerSelection({ ...request, modelId: "unresolvable-fixture" }, chosen.provider as ProviderId),
    ).rejects.toThrow("worker_model_unavailable");
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(true);
    await expect(
      validateWorkerSelection({ ...request, modelId: chosen.id }, chosen.provider as ProviderId),
    ).rejects.toThrow("worker_model_unavailable");
  });

  it("prefers auto-routable host workers while retaining explicit selection under the cost ceiling", async () => {
    const disabled = vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    vi.spyOn(keychain, "getConfiguredProviders").mockResolvedValue([]);
    const parent = "gpt-6.3-astra";
    const legacy = "gpt-5.4";
    expect(getModelInfo(legacy)?.tierRouting).toBe(false);
    expect(await hostWorkerModel(parent)).toBe("gpt-6.1-sol");
    disabled.mockImplementation((id) => id === "gpt-6.1-sol");
    expect(await hostWorkerModel(parent)).toBe("gpt-6-luna");
    const explicit = await validateWorkerSelection(
      { agent: "verify", description: "Review", prompt: "Inspect", modelId: legacy },
      "openai",
      parent,
    );
    expect(explicit.modelId).toBe(legacy);
    disabled.mockImplementation((id) => id !== legacy && id !== parent);
    expect(await hostWorkerModel(parent)).toBe(legacy);
  });

  it("hostWorkerModel skips accounts-unusable models in rank order and refuses when none remain", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    vi.spyOn(keychain, "getConfiguredProviders").mockResolvedValue([]);
    const parent = "gpt-6.3-astra";
    const natural = await hostWorkerModel(parent);
    const skipped: Array<{ modelId: string; reason: string }> = [];
    const next = await hostWorkerModel(parent, {
      unusableReason: (id) => (id === natural ? "rejected for fixture account" : undefined),
      skipped,
    });
    expect(next).not.toBe(natural);
    expect(skipped).toEqual([{ modelId: natural, reason: "rejected for fixture account" }]);
    await expect(hostWorkerModel(parent, { unusableReason: () => "all rejected" })).rejects.toThrow(
      "worker_model_unusable",
    );
  });

  describe("persistent model rejections", () => {
    const request = { agent: "general", description: "Bounded work", prompt: "Inspect assigned scope", writeScope: [] };
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "worker-rejections-"));
      vi.stubEnv("MUONROI_CLI_HOME", home);
      vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
      vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
      vi.spyOn(keychain, "getConfiguredProviders").mockResolvedValue([]);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const pick = () => {
      const rank = { fast: 0, balanced: 1, premium: 2 } as const;
      const eligible = MODELS.filter((row) => row.provider && row.tier && isWorkerModelEligible(row));
      const premium = eligible.find(
        (parent) =>
          parent.tier === "premium" &&
          eligible.filter(
            (row) =>
              row.provider === parent.provider &&
              rank[row.tier!] < rank[parent.tier!] &&
              row.inputPrice <= parent.inputPrice &&
              row.outputPrice <= parent.outputPrice,
          ).length > 0,
      )!;
      const cheap = eligible.find(
        (row) =>
          row.provider === premium.provider &&
          rank[row.tier!] < rank.premium &&
          row.inputPrice <= premium.inputPrice &&
          row.outputPrice <= premium.outputPrice,
      )!;
      return { premium, cheap, provider: premium.provider as ProviderId };
    };

    it("drops a rejected model from the inventory for that auth mode only", async () => {
      const { premium, cheap, provider } = pick();
      const { currentAuthMode, recordModelRejection } = await import("../providers/model-rejections.js");
      const mode = await currentAuthMode(provider);
      const other = mode === "subscription" ? "api-key" : "subscription";
      const ids = async () => (await workerModelInventory(provider, premium.id)).map((row) => String(row.modelId));
      expect(await ids()).toContain(cheap.id);

      await recordModelRejection({ provider, authMode: other, modelId: cheap.id, reason: "other mode" });
      expect(await ids()).toContain(cheap.id);

      await recordModelRejection({ provider, authMode: mode, modelId: cheap.id, reason: "HTTP 400 fixture" });
      expect(await ids()).not.toContain(cheap.id);
    });

    it("validateWorkerSelection refuses a rejected id with the provider, reason and time", async () => {
      const { premium, cheap, provider } = pick();
      const { currentAuthMode, recordModelRejection } = await import("../providers/model-rejections.js");
      await recordModelRejection({
        provider,
        authMode: await currentAuthMode(provider),
        modelId: cheap.id,
        reason: "HTTP 400 fixture",
        at: "2026-12-17T07:26:11.000Z",
      });
      await expect(validateWorkerSelection({ ...request, modelId: cheap.id }, provider, premium.id)).rejects.toThrow(
        `worker_model_rejected: "${cheap.id}" was refused by ${provider} for this account (HTTP 400 fixture, at 2026-12-17T07:26:11.000Z). Choose another model from worker_models.`,
      );
    });

    it("never falls back to the premium orchestrator when every cheaper model is rejected", async () => {
      const { premium, provider } = pick();
      const { currentAuthMode, recordModelRejection } = await import("../providers/model-rejections.js");
      const eligible = MODELS.filter((row) => row.provider && row.tier && isWorkerModelEligible(row));
      const ceiling = workerCostCeiling(premium.id, eligible)!;
      const cheaper = eligible.filter((row) => row.provider === provider && row.id !== premium.id && ceiling(row));
      expect(cheaper.length).toBeGreaterThan(0);
      const authMode = await currentAuthMode(provider);
      for (const row of cheaper)
        await recordModelRejection({ provider, authMode, modelId: row.id, reason: "HTTP 400 fixture" });

      expect(await workerModelInventory(provider, premium.id)).toEqual([]);
      await expect(validateWorkerSelection({ ...request, modelId: premium.id }, provider, premium.id)).rejects.toThrow(
        "worker_models_exhausted",
      );
      await expect(hostWorkerModel(premium.id)).rejects.toThrow("worker_model_unusable");
    });

    it("hostWorkerModel skips a rejected model and reports it as skipped", async () => {
      const parent = "gpt-6.3-astra"; // same catalog fixture the host-worker tests above use
      const provider = getModelInfo(parent)!.provider as ProviderId;
      const premium = { id: parent };
      const { currentAuthMode, recordModelRejection } = await import("../providers/model-rejections.js");
      const natural = await hostWorkerModel(premium.id);
      await recordModelRejection({
        provider,
        authMode: await currentAuthMode(provider),
        modelId: natural,
        reason: "HTTP 400 fixture",
      });
      const skipped: Array<{ modelId: string; reason: string }> = [];
      const next = await hostWorkerModel(premium.id, { unusableReason: () => undefined, skipped });
      expect(next).not.toBe(natural);
      expect(skipped).toEqual([{ modelId: natural, reason: "HTTP 400 fixture" }]);
      expect(await hostWorkerModel(premium.id)).not.toBe(natural);
    });
  });

  it("workers cost less than the orchestrator: lower tier, no higher price, else only main's own model", async () => {
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    vi.spyOn(keychain, "getConfiguredProviders").mockResolvedValue([]);
    const rank = { fast: 0, balanced: 1, premium: 2 } as const;
    const eligible = MODELS.filter((row) => row.provider && row.tier && isWorkerModelEligible(row));
    const cheaperThan = (parent: (typeof MODELS)[number]) =>
      eligible.filter(
        (row) =>
          row.provider === parent.provider &&
          rank[row.tier!] < rank[parent.tier!] &&
          row.inputPrice <= parent.inputPrice &&
          row.outputPrice <= parent.outputPrice,
      );
    // A premium orchestrator whose provider also serves a cheaper lower-tier model.
    const premium = eligible.find((row) => row.tier === "premium" && cheaperThan(row).length > 0)!;
    expect(premium).toBeDefined();
    const provider = premium.provider as ProviderId;
    const cheap = cheaperThan(premium)[0]!;
    const request = { agent: "general", description: "Bounded work", prompt: "Inspect assigned scope", writeScope: [] };

    const listed = (await workerModelInventory(provider, premium.id)).map((row) => String(row.modelId));
    expect(listed).toContain(cheap.id);
    expect(listed).not.toContain(premium.id);
    await expect(validateWorkerSelection({ ...request, modelId: premium.id }, provider, premium.id)).rejects.toThrow(
      "worker_model_above_orchestrator",
    );
    expect((await validateWorkerSelection({ ...request, modelId: cheap.id }, provider, premium.id)).modelId).toBe(
      cheap.id,
    );

    // Nothing cheaper than a fast orchestrator: only its own model, never one above it.
    const fast = eligible.find((row) => row.provider === provider && row.tier === "fast");
    if (fast) {
      expect((await workerModelInventory(provider, fast.id)).map((row) => String(row.modelId))).toEqual([fast.id]);
      await expect(validateWorkerSelection({ ...request, modelId: premium.id }, provider, fast.id)).rejects.toThrow(
        "worker_model_above_orchestrator",
      );
    }

    // A pricier lower-tier model is refused: cheaper means price too, not tier alone.
    const pricey = { ...cheap, id: "pricey-fixture", outputPrice: premium.outputPrice + 1 };
    expect(workerCostCeiling(premium.id, [cheap, pricey])!(pricey)).toBe(false);
    // Unknown orchestrator model: no catalog tier or price to compare, so no ceiling.
    expect(workerCostCeiling("unresolvable-fixture", eligible)).toBeUndefined();

    // Host-dispatched verifier (plan revalidation): best tier under the ceiling on main's provider.
    const hostPick = getModelInfo(await hostWorkerModel(premium.id))!;
    expect(hostPick.provider).toBe(provider);
    expect(rank[hostPick.tier!]).toBe(Math.max(...cheaperThan(premium).map((row) => rank[row.tier!])));
    if (fast) expect(await hostWorkerModel(fast.id)).toBe(fast.id);
    expect(await hostWorkerModel("unresolvable-fixture")).toBe("unresolvable-fixture");
  });

  it("native root schemas expose explicit dispatch and forward model/effort/grants in agent and ask modes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "orchestration-schema-"));
    const bash = new BashTool(cwd);
    const run = vi.fn().mockResolvedValue({ success: true, output: "saved launch receipt" });
    try {
      const tools = createBuiltinTools(bash, "agent", {
        executionRole: "orchestrator",
        runTask: run,
        runDelegation: run,
      });
      const schema = asSchema(tools.task!.inputSchema).jsonSchema as {
        properties: Record<string, unknown>;
        required: string[];
      };
      expect(schema.properties).toHaveProperty("modelId");
      expect(schema.required).toContain("modelId");
      // The reviewOf guidance must land before the call (worker_capability_refused x3 in session 26516fe0c62e).
      const reviewOfDescription = (schema.properties.reviewOf as { description: string }).description;
      expect(reviewOfDescription).toContain("read_file/grep/lsp_query/verification_run only");
      expect(reviewOfDescription).toContain("agent=verify WITHOUT reviewOf first");
      const input = {
        agent: "general",
        description: "Owned scope",
        prompt: "Seven fields",
        modelId: "fixture-model",
        reasoningEffort: "high",
        allowedMcpTools: ["mcp_docs__read"],
        background: true,
      };
      await tools.task!.execute!(input, { toolCallId: "fixture-call", messages: [] });
      expect(run).toHaveBeenCalledWith(expect.objectContaining(input));
      const ask = createBuiltinTools(bash, "ask", { executionRole: "orchestrator", runTask: run, runDelegation: run });
      expect(ask.worker_models).toBeDefined();
      expect(ask.ee_query).toBeDefined();
      expect(String(await ask.task!.execute!(input, { toolCallId: "blocked", messages: [] }))).toContain(
        "worker_role_refused",
      );
      await ask.task!.execute!({ ...input, agent: "explore" }, { toolCallId: "read-only", messages: [] });
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ agent: "explore", modelId: "fixture-model" }));
    } finally {
      await bash.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
