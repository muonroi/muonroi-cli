/**
 * Behaviour goldens for registry paths the existing specs left uncovered (scoped
 * coverage run at bcec65aa; see docs/superpowers/plans/2026-12-20-tool-registry-split.md).
 * They pin today's behaviour before the per-responsibility split moves the code:
 *  - bash: record-then-block on the foreground path, the background branch (block, no
 *    record), the safety-approval override (once/session consumption, skips every gate
 *    and bashSafetyBlock, never records), worker refusal before the override, the push
 *    gate warning footer;
 *  - recordGateEvidence: refused run_gate and non-runner verification_run are not recorded;
 *  - vision tools use the registration-time cwd;
 *  - list_tools precedence getToolSet > scoped filter > liveToolSet > own set;
 *  - worker_models paging.
 * A fake BashTool returns canned results: no command on these paths ever runs.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { dynamicTool, jsonSchema, type ToolSet } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolResult } from "../../types/index.js";
import type { BashTool } from "../bash.js";
import * as gitSafety from "../git-safety.js";
import { createBuiltinTools, setLiveToolSet } from "../registry.js";
import type { GateCatalog } from "../run-gate.js";

vi.mock("../git-safety.js", async (original) => {
  const real = await original<typeof import("../git-safety.js")>();
  return {
    ...real,
    recordBashRun: vi.fn(real.recordBashRun),
    recordCommandOutcome: vi.fn(real.recordCommandOutcome),
    recordGateRun: vi.fn(real.recordGateRun),
    recordVerificationRun: vi.fn(real.recordVerificationRun),
  };
});

const verificationOutputs: string[] = [];
vi.mock("../native-tools.js", async (original) => {
  const real = await original<typeof import("../native-tools.js")>();
  return {
    ...real,
    registerNativeMuonroiTools: (tools: ToolSet) => {
      tools.verification_run = dynamicTool({
        description: "fixture verification_run",
        inputSchema: jsonSchema({ type: "object", properties: { files: { type: "array" } } }),
        execute: async () => verificationOutputs.shift() ?? "",
      });
    },
  };
});

vi.mock("../../providers/vision-proxy.js", async (original) => ({
  ...(await original<typeof import("../../providers/vision-proxy.js")>()),
  needsVisionProxy: (modelId: string) => modelId === "behaviour-fixture-text-only",
}));
const visionCalls: Array<{ fn: string; cwd: string }> = [];
vi.mock("../../providers/mcp-vision-bridge.js", async (original) => ({
  ...(await original<typeof import("../../providers/mcp-vision-bridge.js")>()),
  analyzeImageFromSource: async (_src: string, _q: string, cwd: string) => {
    visionCalls.push({ fn: "analyze_image", cwd });
    return "observed";
  },
  askVisionProxy: async (_q: string, _id: string, cwd: string) => {
    visionCalls.push({ fn: "ask_vision_proxy", cwd });
    return "observed";
  },
}));

const inventory = Array.from({ length: 35 }, (_, i) => ({ modelId: `fixture-worker-${i}` }));
vi.mock("../../orchestrator/orchestration-policy.js", async (original) => ({
  ...(await original<typeof import("../../orchestrator/orchestration-policy.js")>()),
  workerModelInventory: async () => inventory,
}));

const BLOCKED = "BLOCKED (catastrophic): mkfs formats a filesystem (fixture)";

/** A BashTool stand-in: records what it was asked to run and returns canned results. */
function fakeBash(cwd: string, results: { execute?: ToolResult; background?: ToolResult } = {}) {
  const ran: string[] = [];
  let current = cwd;
  const bash = {
    getCwd: () => current,
    setCwd: (next: string) => {
      current = next;
    },
    execute: async (command: string) => {
      ran.push(command);
      return results.execute ?? { success: true, output: `ran: ${command}` };
    },
    startBackground: async (command: string) => {
      ran.push(`bg:${command}`);
      return results.background ?? { success: true, output: "started 1" };
    },
    hasRunningBackgroundJobs: async () => false,
    getProcessLogs: async () => ({ success: true, output: "" }),
    stopProcess: async () => ({ success: true, output: "" }),
    listProcesses: () => ({ success: true, output: "" }),
    cleanup: async () => undefined,
  };
  return { bash: bash as unknown as BashTool & { setCwd(next: string): void }, ran };
}

async function exec(tools: ToolSet, name: string, input: unknown, extra: Record<string, unknown> = {}) {
  const tool = tools[name] as { execute?: (input: unknown, extra: unknown) => Promise<unknown> };
  if (!tool?.execute) throw new Error(`${name} has no execute`);
  return tool.execute(input, { toolCallId: "golden-call", messages: [], ...extra });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(os.tmpdir(), "registry-golden-"));
  vi.mocked(gitSafety.recordBashRun).mockClear();
  vi.mocked(gitSafety.recordCommandOutcome).mockClear();
  vi.mocked(gitSafety.recordGateRun).mockClear();
  vi.mocked(gitSafety.recordVerificationRun).mockClear();
  delete globalThis.__muonroiSafetyApproved;
  visionCalls.length = 0;
  verificationOutputs.length = 0;
});
afterEach(() => {
  delete globalThis.__muonroiSafetyApproved;
  setLiveToolSet(null);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("bash: safety block placement", () => {
  it("foreground: a blocked run is recorded first, then returned as a failure object", async () => {
    const { bash } = fakeBash(dir, { execute: { success: false, error: BLOCKED } });
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-fg" });
    const out = await exec(tools, "bash", { command: "echo blocked-probe" });
    expect(out).toEqual({ success: false, error: BLOCKED });
    expect(gitSafety.recordCommandOutcome).toHaveBeenCalledWith("golden-fg", "echo blocked-probe", false);
    expect(gitSafety.recordBashRun).toHaveBeenCalledWith(
      "golden-fg",
      dir,
      "echo blocked-probe",
      false,
      expect.any(Number),
    );
  });

  it("background: a blocked start is returned as a failure object and never recorded", async () => {
    const { bash, ran } = fakeBash(dir, { background: { success: false, error: BLOCKED } });
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-bg" });
    const out = await exec(tools, "bash", { command: "echo blocked-probe", background: true });
    expect(out).toEqual({ success: false, error: BLOCKED });
    expect(ran).toEqual(["bg:echo blocked-probe"]);
    expect(gitSafety.recordBashRun).not.toHaveBeenCalled();
    expect(gitSafety.recordCommandOutcome).not.toHaveBeenCalled();
  });

  it("background: a successful start returns the formatted text", async () => {
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-bg-ok" });
    expect(await exec(tools, "bash", { command: "echo started", background: true })).toBe("started 1");
  });
});

describe("bash: safety-approval override", () => {
  it("a once approval matched by command runs, is consumed, and skips every gate", async () => {
    const { bash, ran } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-once" });
    const command = "git commit --no-verify -m fixture";
    // Without an approval the hook-bypass gate refuses it before anything runs.
    expect(await exec(tools, "bash", { command })).toMatch(
      /^BLOCKED \(git-safety\): refusing `git commit --no-verify`/,
    );
    expect(ran).toEqual([]);
    globalThis.__muonroiSafetyApproved = new Map([["blocked-call", { kind: "once", command }]]);
    const out = await exec(tools, "bash", { command }, { toolCallId: "retry-call" });
    expect(out).toBe(`ran: ${command}`);
    expect(ran).toEqual([command]);
    expect(globalThis.__muonroiSafetyApproved.size).toBe(0);
    // The override path never feeds the push-gate ledger.
    expect(gitSafety.recordBashRun).not.toHaveBeenCalled();
  });

  it("a session approval matched by toolCallId stays in the map", async () => {
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-session" });
    globalThis.__muonroiSafetyApproved = new Map([["same-call", { kind: "session", command: "other" }]]);
    expect(await exec(tools, "bash", { command: "echo approved" }, { toolCallId: "same-call" })).toBe(
      "ran: echo approved",
    );
    expect(globalThis.__muonroiSafetyApproved.get("same-call")).toEqual({ kind: "session", command: "other" });
  });

  it("an approved run that comes back BLOCKED is returned as formatted text, not a failure object", async () => {
    const { bash } = fakeBash(dir, { execute: { success: false, error: BLOCKED } });
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-approved-block" });
    globalThis.__muonroiSafetyApproved = new Map([["c", { kind: "once", command: "echo blocked-probe" }]]);
    expect(await exec(tools, "bash", { command: "echo blocked-probe" })).toBe(`ERROR: ${BLOCKED}`);
  });

  it("worker process refusal applies before the override", async () => {
    const { bash, ran } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-worker", executionRole: "worker" });
    globalThis.__muonroiSafetyApproved = new Map([["c", { kind: "once", command: "taskkill /PID 1" }]]);
    const out = await exec(tools, "bash", { command: "taskkill /PID 1" });
    expect(typeof out === "string" && out.length > 0).toBe(true);
    expect(ran).toEqual([]);
    expect(globalThis.__muonroiSafetyApproved.size).toBe(1);
  });
});

describe("bash: push gate warning footer", () => {
  it("a push allowed without a test gate carries the git-safety warning", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const { bash, ran } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-push-warning" });
    const out = await exec(tools, "bash", { command: "git push origin main" });
    expect(ran).toEqual(["git push origin main"]);
    expect(out).toMatch(
      /^ran: git push origin main\n\n\[git-safety warning: no test gate detected in the verify recipe/,
    );
  });
});

describe("recordGateEvidence", () => {
  const catalog: GateCatalog = { source: "golden", gates: [{ id: "build-1", kind: "build", command: "echo build" }] };

  it("a refused run_gate call is not recorded", async () => {
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", {
      sessionId: "golden-gate",
      writeScope: ["src/"],
      gateCatalog: catalog,
    });
    const out = await exec(tools, "run_gate", { gate: "missing", command: "echo nope" });
    expect(out).toMatch(/^ERROR: run_gate_refused/);
    expect(gitSafety.recordGateRun).not.toHaveBeenCalled();
  });

  it("verification_run: a runner outcome is recorded; an argument rejection and unparseable output are not", async () => {
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-verify" });
    verificationOutputs.push(
      JSON.stringify({ success: false, output: "1 failed\nexit=1" }),
      JSON.stringify({ success: false, output: "files must be test files" }),
      "{not json",
    );
    const files = ["src/a.test.ts"];
    await exec(tools, "verification_run", { files });
    expect(gitSafety.recordVerificationRun).toHaveBeenCalledWith("golden-verify", files, false);
    await exec(tools, "verification_run", { files });
    expect(await exec(tools, "verification_run", { files })).toBe("{not json");
    expect(gitSafety.recordVerificationRun).toHaveBeenCalledTimes(1);
  });
});

describe("vision tools", () => {
  it("analyze_image and ask_vision_proxy use the cwd captured at registration", async () => {
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { modelId: "behaviour-fixture-text-only" });
    bash.setCwd(join(dir, "moved"));
    await exec(tools, "analyze_image", { image_source: "a.png" });
    await exec(tools, "ask_vision_proxy", { question: "what?" });
    expect(visionCalls).toEqual([
      { fn: "analyze_image", cwd: dir },
      { fn: "ask_vision_proxy", cwd: dir },
    ]);
  });
});

describe("list_tools precedence", () => {
  const live: ToolSet = {
    mcp_live__probe: dynamicTool({ description: "live", inputSchema: jsonSchema({}), execute: async () => "" }),
  };
  const counts = async (tools: ToolSet) =>
    JSON.parse((await exec(tools, "list_tools", { category: "mcp" })) as string).mcp_count as number;

  it("getToolSet wins over the published live set", async () => {
    setLiveToolSet(live);
    const { bash } = fakeBash(dir);
    expect(await counts(createBuiltinTools(bash, "agent", { getToolSet: () => ({}) }))).toBe(0);
  });

  it("a scoped worker lists its own filtered set, not the live set", async () => {
    setLiveToolSet(live);
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { writeScope: ["src/"], gateCatalog: { source: "g", gates: [] } });
    expect(await counts(tools)).toBe(0);
    const all = JSON.parse((await exec(tools, "list_tools", {})) as string) as { native: string[] };
    expect(all.native.some((line) => line.startsWith("bash:"))).toBe(false);
  });

  it("otherwise the published live set wins over the own set", async () => {
    setLiveToolSet(live);
    const { bash } = fakeBash(dir);
    expect(await counts(createBuiltinTools(bash, "agent"))).toBe(1);
    setLiveToolSet(null);
    expect(await counts(createBuiltinTools(bash, "agent"))).toBe(0);
  });
});

describe("worker_models paging", () => {
  it("pages 30 at a time with nextOffset until the end", async () => {
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { executionRole: "orchestrator" });
    const first = (await exec(tools, "worker_models", {})) as { models: unknown[]; total: number; nextOffset?: number };
    expect(first.models).toHaveLength(30);
    expect(first.total).toBe(35);
    expect(first.nextOffset).toBe(30);
    const second = (await exec(tools, "worker_models", { offset: 30 })) as { models: unknown[]; nextOffset?: number };
    expect(second.models).toEqual(inventory.slice(30));
    expect(second.nextOffset).toBeUndefined();
  });
});

describe("bash: empty-command streak", () => {
  it("escalates from guidance to a session block on the third empty call, and resets on a real one", async () => {
    const { bash, ran } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", { sessionId: "golden-empty" });
    // A keyless call is the arg guard's: it never reaches the bash tool or its streak.
    expect(await exec(tools, "bash", {})).toMatchObject({
      success: false,
      output: expect.stringMatching(/^BLOCKED \(empty-bash\): bash was called without usable arguments/),
    });
    expect(await exec(tools, "bash", { command: " " })).toMatch(
      /^BLOCKED \(empty-bash\): the `bash` tool requires a non-empty "command" string, but the call had empty/,
    );
    expect(await exec(tools, "bash", { command: "" })).toMatch(
      /^BLOCKED \(empty-bash\): ERROR \(2nd consecutive empty bash call\)/,
    );
    expect(await exec(tools, "bash", { command: "  " })).toMatch(/3\+ times in a row\. Bash is now DISABLED/);
    expect(await exec(tools, "bash", { command: "echo real" })).toMatch(/^ran: echo real/);
    expect(await exec(tools, "bash", { command: " " })).toMatch(/but the call had empty arguments/);
    expect(ran).toEqual(["echo real"]);
  });
});

describe("delegation and process tool wiring", () => {
  it("each tool calls its own host callback with the call's arguments", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const cb =
      (name: string) =>
      async (...args: unknown[]) => {
        calls.push([name, args]);
        return { success: true, output: `${name} ok` };
      };
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", {
      executionRole: "orchestrator",
      sendDelegation: cb("send"),
      readDelegation: cb("read"),
      acceptDelegation: cb("accept"),
      listDelegations: cb("list"),
      killDelegation: cb("kill"),
      consultParentSession: async (question: string) => {
        calls.push(["consult", [question]]);
        return "advice";
      },
      readPilContext: () => ({ success: true, output: "pil ready" }),
    });
    const signal = new AbortController().signal;
    expect(
      await exec(tools, "delegation_send", { id: "j1", message: "go", writeScope: [] }, { abortSignal: signal }),
    ).toBe("send ok");
    expect(await exec(tools, "delegation_read", { id: "j1", maxChars: 3000 })).toBe("read ok");
    expect(await exec(tools, "delegation_read", { id: "j2" })).toBe("read ok");
    const acceptInput = { jobId: "j1", resultVersion: "v1", reviewJobId: "r1", reviewResultVersion: "rv1" };
    expect(await exec(tools, "delegation_accept", acceptInput)).toBe("accept ok");
    expect(await exec(tools, "delegation_list", {})).toBe("list ok");
    expect(await exec(tools, "delegation_kill", { id: "j1" })).toBe("kill ok");
    expect(await exec(tools, "consult_parent_session", { question: "which way?" })).toBe("advice");
    expect(await exec(tools, "read_pil_context", {})).toBe("pil ready");
    expect(calls).toEqual([
      ["send", ["j1", "go", undefined, "golden-call", signal, []]],
      ["read", ["j1", { resultVersion: undefined, offset: undefined, maxChars: 3000 }]],
      ["read", ["j2", undefined]],
      ["accept", [acceptInput]],
      ["list", []],
      ["kill", ["j1"]],
      ["consult", ["which way?"]],
    ]);
  });

  it("worker_message forwards kind, message, call id, wait flag and default timeout", async () => {
    const seen: unknown[][] = [];
    const { bash } = fakeBash(dir);
    const tools = createBuiltinTools(bash, "agent", {
      executionRole: "worker",
      workerMessage: async (...args: unknown[]) => {
        seen.push(args.slice(0, 5));
        return { success: true, output: "delivered" };
      },
    });
    expect(await exec(tools, "worker_message", { kind: "question", message: "blocked?" })).toBe("delivered");
    expect(seen).toEqual([["question", "blocked?", "golden-call", true, 300000]]);
  });

  it("process tools delegate to the BashTool", async () => {
    const { bash } = fakeBash(dir);
    const seen: string[] = [];
    Object.assign(bash, {
      getProcessLogs: async (id: number, tail?: number) => {
        seen.push(`logs ${id} ${tail}`);
        return { success: true, output: "log lines" };
      },
      stopProcess: async (id: number) => {
        seen.push(`stop ${id}`);
        return { success: false, error: "not owned" };
      },
      listProcesses: () => ({ success: true, output: "none" }),
    });
    const tools = createBuiltinTools(bash, "agent");
    expect(await exec(tools, "process_logs", { id: 3, tail: 5 })).toBe("log lines");
    expect(await exec(tools, "process_stop", { id: 4 })).toBe("ERROR: not owned");
    expect(await exec(tools, "process_list", {})).toBe("none");
    expect(seen).toEqual(["logs 3 5", "stop 4"]);
  });
});
