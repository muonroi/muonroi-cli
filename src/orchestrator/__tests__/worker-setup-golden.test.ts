/**
 * Golden records for StreamRunner.setup (stream-runner.ts): admission short-circuits,
 * the verify sandbox + bootstrap approval, durable tool-evidence capture, worker
 * messaging, the review tool overrides, the explore shell gate, the MCP merge, the
 * capability checks, the vision throw and the prompt/grant tail. See worker-setup-golden.ts.
 * Recorded before the setup split; never changed by a move commit.
 */
import { dynamicTool, jsonSchema } from "ai";
import { beforeAll, describe, expect, it } from "vitest";
import { registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { callTool, runSetupGolden, type SetupOverride } from "./worker-setup-golden.js";

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

const RECIPE = { kind: "fixture", gates: [{ id: "tests", command: "fixture-test" }] };

/** prepareVerifySandbox stand-in: optionally runs the bootstrap approval, then returns a fixed recipe. */
const verifySandbox =
  (bootstrap: boolean): SetupOverride =>
  async (args) => {
    const approve = args[5] as ((operation: unknown) => Promise<void>) | undefined;
    if (bootstrap && approve) await approve({ command: "fixture-bootstrap" });
    return { sandboxSettings: { allowNet: true, fixture: "prepared" }, profile: { recipe: RECIPE } };
  };

const noClientTools: SetupOverride = (args, original) => {
  const caps = original(...args) as object;
  return Object.assign(Object.create(caps), { supportsClientTools: () => false });
};

const docTool = dynamicTool({
  description: "Fixture MCP search",
  inputSchema: jsonSchema({ type: "object", properties: {} }),
  execute: async () => "MCP_FIXTURE",
});

describe("StreamRunner.setup golden — admission", () => {
  it("refuses an MCP grant on a file-scoped job (workerMcpGrantError)", async () => {
    expect(
      await runSetupGolden({ request: { agent: "general", writeScope: ["A/"], allowedMcpTools: ["mcp_x__y"] } }),
    ).toMatchSnapshot();
  });

  it("refuses a scoped run directive no gate serves (workerCommandCapabilityError)", async () => {
    expect(
      await runSetupGolden({ request: { agent: "general", writeScope: ["A/"], prompt: "Edit A then run npm test" } }),
    ).toMatchSnapshot();
  });

  it("refuses an unknown agent", async () => {
    expect(await runSetupGolden({ request: { agent: "no-such-agent" } })).toMatchSnapshot();
  });

  it("refuses an unbindable write scope", async () => {
    expect(await runSetupGolden({ request: { agent: "general", writeScope: ["../outside/"] } })).toMatchSnapshot();
  });

  it("short-circuits a computer worker on a runtime without client tools", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "computer", modelId: undefined },
        overrides: (ctx) => ({
          getProviderCapabilities: noClientTools,
          // COMPUTER_MODEL is not in the fixture catalog: resolve the fast model instead.
          resolveModelRuntime: (args, original) => original(ctx.fast, ...args.slice(1)),
        }),
      }),
    ).toMatchSnapshot();
  });

  it("resolves a configured custom sub-agent and its model", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "golden-custom" },
        overrides: (ctx) => ({
          loadValidSubAgents: () => [{ name: "golden-custom", model: ctx.balanced, instruction: "Fixture persona" }],
        }),
      }),
    ).toMatchSnapshot();
  });
});

describe("StreamRunner.setup golden — prepared workers", () => {
  it("general worker without a job: routed status, wrappers, provider options, grant tail", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true },
        topModel: "balanced",
        sessionId: "golden-session",
        promptCacheSessionId: "golden-cache-session",
      }),
    ).toMatchSnapshot();
  });

  it("explore worker: ask mode, research context, shell refused by the mutation gate", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "explore" },
        overrides: () => ({ evaluateMutationGate: () => ({ blocked: true, reason: "<fixture gate blocked>" }) }),
        probe: async (prepared) => callTool(prepared, "bash", { command: "echo must-not-run" }, "explore-bash"),
      }),
    ).toMatchSnapshot();
  });

  it("an /ideal run has no step limit; a capability-less runtime gets no tools", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true },
        overrides: () => ({ isIdealRunUnlimited: () => true, getProviderCapabilities: noClientTools }),
      }),
    ).toMatchSnapshot();
  });

  it("vision worker throws after the status, shell, activity and MCP steps", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "vision", modelId: undefined },
        topModel: "balanced",
        overrides: (ctx) => ({
          resolveModelRuntime: (args, original) => original(ctx.fast, ...args.slice(1)),
        }),
      }),
    ).toMatchSnapshot();
  });

  it("file-scoped job worker: scoped tools and the File-scoped execution + worker_message tail", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", writeScope: ["A/"], artifactJobPath: true },
        job: { writeScope: ["A/"] },
      }),
    ).toMatchSnapshot();
  });
});

describe("StreamRunner.setup golden — verify", () => {
  it("prepared recipe JSON reaches the prompt; sandbox settings come from the prepared sandbox", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "verify" },
        overrides: () => ({ prepareVerifySandbox: verifySandbox(true) }),
      }),
    ).toMatchSnapshot();
  });

  it("bootstrap in safe mode asks the owner (verification_bootstrap) on a job", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "verify", artifactJobPath: true },
        job: { agent: "verify" },
        permissionMode: "safe",
        overrides: () => ({
          prepareVerifySandbox: verifySandbox(true),
          requestWorkerApproval: async () => undefined,
        }),
      }),
    ).toMatchSnapshot();
  });

  it("bootstrap in safe mode without an approval channel throws", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "verify" },
        permissionMode: "safe",
        overrides: () => ({ prepareVerifySandbox: verifySandbox(true) }),
      }),
    ).toMatchSnapshot();
  });
});

describe("StreamRunner.setup golden — durable job tools", () => {
  it("saves each executed tool's evidence in call order", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, artifactJobPath: true },
        job: {},
        files: { "a.txt": "alpha\n", "b.txt": "beta\n" },
        probe: async (prepared) => [
          await callTool(prepared, "read_file", { file_path: "a.txt" }, "read-a"),
          await callTool(prepared, "read_file", { file_path: "b.txt" }, "read-b"),
        ],
      }),
    ).toMatchSnapshot();
  });

  it("a failed evidence save marks artifactFailure and fails the call", async () => {
    let calls = 0;
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, artifactJobPath: true },
        job: {},
        files: { "a.txt": "alpha\n" },
        overrides: () => ({
          saveDelegationToolResult: async (args, original) => {
            calls++;
            if (calls === 1) throw new Error("evidence store fixture failure");
            return original(...args);
          },
        }),
        probe: async (prepared) => callTool(prepared, "read_file", { file_path: "a.txt" }, "read-a"),
      }),
    ).toMatchSnapshot();
  });

  it("a throwing tool saves an error result; a failed error save is logged", async () => {
    let calls = 0;
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, artifactJobPath: true },
        job: {},
        overrides: () => ({
          createBuiltinTools: (args, original) => {
            const tools = original(...args) as Record<string, { execute?: unknown }>;
            tools.read_file = {
              ...tools.read_file,
              execute: async () => {
                throw new Error("read fixture failure");
              },
            };
            return tools;
          },
          saveDelegationToolResult: async (args, original) => {
            calls++;
            if (calls === 2) throw new Error("error store fixture failure");
            return original(...args);
          },
        }),
        probe: async (prepared) => [
          await callTool(prepared, "read_file", { file_path: "x.txt" }, "boom-1"),
          await callTool(prepared, "read_file", { file_path: "y.txt" }, "boom-2"),
        ],
      }),
    ).toMatchSnapshot();
  });

  it("worker_message sends progress; a mailbox failure is refused, not thrown", async () => {
    let calls = 0;
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, artifactJobPath: true },
        job: {},
        overrides: () => ({
          appendWorkerMessage: async (args, original) => {
            calls++;
            if (calls === 2) throw new Error("mailbox fixture failure");
            return original(...args);
          },
        }),
        probe: async (prepared) => [
          await callTool(prepared, "worker_message", { kind: "progress", message: "first" }, "msg-1"),
          await callTool(prepared, "worker_message", { kind: "progress", message: "second" }, "msg-2"),
        ],
      }),
    ).toMatchSnapshot();
  });

  it("a terminal job refuses every tool before it runs", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, artifactJobPath: true },
        job: { status: "complete" },
        files: { "a.txt": "alpha\n" },
        probe: async (prepared) => callTool(prepared, "read_file", { file_path: "a.txt" }, "after-terminal"),
      }),
    ).toMatchSnapshot();
  });
});

describe("StreamRunner.setup golden — review", () => {
  it("binds the review manifest, refuses out-of-scope evidence and records review evidence", async () => {
    expect(
      await runSetupGolden({
        request: {
          agent: "verify",
          artifactJobPath: true,
          reviewOf: { jobId: "implementation", resultVersion: "current" },
        },
        job: { agent: "verify" },
        files: { "src/a.ts": "export const a = 1;\n", "../outside.ts": "export const b = 2;\n" },
        overrides: () => ({
          readReviewArtifact: async (args) =>
            args.length <= 2
              ? { success: true, output: "<fixture manifest: tool_call_id=impl-1>" }
              : {
                  success: true,
                  output: `RAW page offset=${String(args[3])} limit=${String(args[4])}`,
                  artifact: { jobId: "implementation", toolCallId: String(args[2]) },
                },
        }),
        probe: async (prepared) => [
          await callTool(prepared, "retrieve_tool_result", { tool_call_id: "impl-1", max_chars: 10 }, "bad-page"),
          await callTool(prepared, "retrieve_tool_result", { tool_call_id: "impl-1", chunk_index: 1 }, "page-1"),
          await callTool(prepared, "read_file", { file_path: "../outside.ts" }, "outside"),
          await callTool(prepared, "read_file", { file_path: "src/a.ts" }, "inside"),
          await callTool(prepared, "grep", { pattern: "const", path: "src" }, "grep-src"),
          await callTool(prepared, "verification_run", { cwd: "..", files: ["src/a.ts"] }, "run-elsewhere"),
          await callTool(prepared, "lsp_query", {}, "lsp-no-path"),
          await callTool(prepared, "read_file", { file_paths: ["src/a.ts", { file_path: "" }] }, "multi-read"),
        ],
      }),
    ).toMatchSnapshot();
  });
});

describe("StreamRunner.setup golden — MCP merge", () => {
  const servers = () => [
    { id: "docs.fixture", label: "Docs fixture", enabled: true, transport: "http", url: "http://127.0.0.1:1/mcp" },
  ];

  it("merges a granted MCP tool and records MCP errors as activity", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, allowedMcpTools: ["mcp_docs_fixture__search"] },
        overrides: () => ({
          loadMcpServers: servers,
          acquireMcpTools: async () => ({
            tools: { mcp_docs_fixture__search: docTool, mcp_other__tool: docTool },
            errors: ["Other fixture: still connecting — available next turn"],
            needsKey: [],
            close: async () => {},
          }),
        }),
      }),
    ).toMatchSnapshot();
  });

  it("throws when a granted MCP tool is unavailable", async () => {
    expect(
      await runSetupGolden({
        request: { agent: "general", sharedExecution: true, allowedMcpTools: ["mcp_docs_fixture__search"] },
        overrides: () => ({
          loadMcpServers: servers,
          acquireMcpTools: async () => ({
            tools: {},
            errors: ["Docs fixture: still connecting — available next turn"],
            needsKey: [],
            close: async () => {},
          }),
        }),
      }),
    ).toMatchSnapshot();
  });
});
