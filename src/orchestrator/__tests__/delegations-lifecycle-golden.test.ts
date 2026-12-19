/**
 * Lifecycle goldens for DelegationManager paths no other suite reached at ea88e309 (scoped
 * coverage in docs/superpowers/plans/2026-12-20-delegations-split.md, gaps G1-G9) plus the
 * setPermissionMode endpoint (0 of its statements covered) and the B1/B2 probes. Landed before
 * the split moved any code; never edited afterwards. The B1/B2 cases pin CURRENT behaviour
 * (recorded as possible bugs in the plan, not fixed on the split branch).
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cp = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock("child_process", async (original) => {
  const actual = await original<typeof import("child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) =>
      (args[1] as string[])?.includes("--background-task-file") ? cp.spawn(...args) : actual.spawn(...args),
    execFile: (...args: unknown[]) =>
      args[0] === "taskkill" ? cp.execFile(...args) : (actual.execFile as (...a: unknown[]) => unknown)(...args),
  };
});

import {
  completeDelegation,
  DelegationManager,
  loadDelegation,
  readReviewArtifact,
  type StoredDelegation,
  saveDelegationToolResult,
} from "../delegations.js";
import { sourceFingerprint } from "../review-evidence.js";

let home: string;
let cwd: string;
let dir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-dl-life-"));
  cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  vi.stubEnv("MUONROI_CLI_HOME", home);
  vi.stubEnv("MUONROI_BACKGROUND_CHILD", "0");
  dir = path.join(home, "delegations", `project-${createHash("sha1").update(cwd).digest("hex").slice(0, 10)}`);
  fs.mkdirSync(dir, { recursive: true });
  cp.spawn.mockReset();
  cp.execFile.mockReset();
  cp.spawn.mockImplementation(() => Object.assign(new EventEmitter(), { pid: 424242, unref() {} }));
  cp.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) =>
    cb(null),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}, 60_000);

function seed(id: string, overrides: Partial<StoredDelegation> & Record<string, unknown> = {}, at = dir): string {
  const record = {
    id,
    agent: "general",
    kind: "task",
    description: `Lifecycle ${id}`,
    prompt: "Lifecycle fixture",
    cwd,
    model: "fixture-model",
    sandboxMode: "off",
    maxToolRounds: 3,
    maxTokens: 100,
    status: "running",
    startedAt: new Date().toISOString(),
    outputPath: path.join(at, `${id}.md`),
    parentSessionId: "owner",
    ...overrides,
  };
  fs.mkdirSync(at, { recursive: true });
  const jobPath = path.join(at, `${id}.json`);
  fs.writeFileSync(jobPath, JSON.stringify(record, null, 2));
  return jobPath;
}
const manager = (owner: string | null = "owner") =>
  new DelegationManager(
    () => cwd,
    () => owner ?? undefined,
  );
const record = (jobPath: string) => JSON.parse(fs.readFileSync(jobPath, "utf8")) as StoredDelegation;
const fixtureKey = ["fixture", "session", "key"].join("-");
const options = { model: "fixture-model", sandboxMode: "off" as const, maxToolRounds: 3, maxTokens: 777 };

/** process.kill stub: signal 0 answers "alive" while `alive()` is true; never signals a real pid. */
function stubKill(alive: () => boolean, onTerm?: () => void) {
  return vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (signal === 0) {
      if (alive()) return true;
      throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" });
    }
    onTerm?.();
    return true;
  }) as typeof process.kill);
}

describe("G1 cross-scope job registry", () => {
  it("finds an owned job saved under another scope and refuses an id saved under two", async () => {
    const otherA = path.join(home, "delegations", "elsewhere-aaaaaaaaaa");
    const otherB = path.join(home, "delegations", "elsewhere-bbbbbbbbbb");
    seed("moved-job", { status: "complete", outputPath: path.join(otherA, "moved-job.md") }, otherA);
    fs.writeFileSync(path.join(otherA, "moved-job.md"), "moved body");
    seed("foreign-job", { parentSessionId: "someone-else" }, otherA);
    seed("twin-job", { status: "complete" }, otherA);
    seed("twin-job", { status: "complete" }, otherB);
    const owner = manager();
    expect((await owner.list()).map((run) => run.id).sort()).toEqual(["moved-job", "twin-job", "twin-job"]);
    expect((await owner.readResult("moved-job", false)).success).toBe(true);
    await expect(owner.readResult("twin-job")).rejects.toThrow(
      'Delegation ID "twin-job" is ambiguous across this session\'s saved scopes.',
    );
    await expect(owner.kill("twin-job")).rejects.toThrow(/ambiguous/);
    // Without an owner only the local scope is searched.
    expect(await manager(null).list()).toEqual([]);
  });
});

describe("G2 kill", () => {
  it("cancels a running job whose PID was never recorded", async () => {
    const jobPath = seed("no-pid");
    const result = await manager().kill("no-pid");
    expect(result).toEqual({
      success: true,
      output: 'Delegation "no-pid" marked as cancelled (no active process ID was found).',
    });
    expect(record(jobPath)).toMatchObject({ status: "cancelled", error: "Cancelled: Process PID was not recorded." });
  });

  it("terminates a live worker and waits for it to exit", async () => {
    const jobPath = seed("live-pid", { pid: 515151 });
    let probes = 0;
    let terminated = false;
    stubKill(
      () => !terminated || ++probes < 2,
      () => {
        terminated = true;
      },
    );
    cp.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      terminated = true;
      cb(null);
    });
    const result = await manager().kill("live-pid");
    expect(result).toEqual({ success: true, output: 'Delegation "live-pid" (PID: 515151) has been terminated.' });
    expect(record(jobPath)).toMatchObject({ status: "cancelled", error: "Cancelled by user." });
    if (process.platform === "win32")
      expect(cp.execFile).toHaveBeenCalledWith(
        "taskkill",
        ["/F", "/T", "/PID", "515151"],
        { timeout: 3000, windowsHide: true },
        expect.any(Function),
      );
  });

  it("reports a worker that remained alive and leaves it running", async () => {
    const jobPath = seed("stuck-pid", { pid: 525252 });
    stubKill(() => true);
    const result = await manager().kill("stuck-pid");
    expect(result).toEqual({
      success: false,
      output: 'Failed to terminate delegation "stuck-pid": Error: Worker remained alive after termination request',
    });
    expect(record(jobPath).status).toBe("running");
  }, 20_000);

  it("a failed termination request of an already-dead worker still records the cancellation", async () => {
    const jobPath = seed("gone-pid", { pid: 535353 });
    let terminated = false;
    stubKill(
      () => !terminated,
      () => {
        terminated = true;
        throw new Error("EPERM fixture");
      },
    );
    cp.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      terminated = true;
      cb(new Error("taskkill fixture failure"));
    });
    const result = await manager().kill("gone-pid");
    expect(result).toEqual({ success: true, output: 'Delegation "gone-pid" (PID: 535353) has been terminated.' });
    expect(record(jobPath).status).toBe("cancelled");
  });
});

describe("G3 tool evidence limits", () => {
  it("refuses the 1001st capture with a durable artifactError and ignores finished jobs", async () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({
      toolCallId: `c${i}`,
      toolName: "read_file",
      fileName: `f${i}.json`,
      digest: "d",
      bytes: 1,
      capturedAt: "2026-12-20T00:00:00.000Z",
    }));
    const jobPath = seed("full-job", { toolArtifacts: entries });
    await expect(saveDelegationToolResult(jobPath, "c1000", "read_file", {}, {})).rejects.toThrow(
      "Tool evidence limit exceeded (1000 calls, 16MiB/result, 64MiB/job); no partial evidence acceptance.",
    );
    expect(record(jobPath).artifactError).toBe(
      "Tool evidence limit exceeded (1000 calls, 16MiB/result, 64MiB/job); no partial evidence acceptance.",
    );
    expect(record(jobPath).toolArtifacts).toHaveLength(1000);
    const done = seed("done-job", { status: "complete" });
    await saveDelegationToolResult(done, "late", "read_file", {}, {});
    expect(record(done).toolArtifacts).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "done-job.tools"))).toBe(false);
  });
});

describe("G4 acceptance refusals not reached elsewhere", () => {
  async function implementation() {
    const jobPath = seed("impl");
    await completeDelegation(jobPath, "Implemented.");
    return record(jobPath);
  }
  async function reviewJob(
    target: StoredDelegation,
    hostReview: Partial<NonNullable<StoredDelegation["hostReview"]>>,
    output: string,
    evidence: NonNullable<NonNullable<StoredDelegation["hostReview"]>["toolEvidence"]>,
  ) {
    const jobPath = seed("review", {
      agent: "verify",
      reviewOf: { jobId: target.id, resultVersion: target.resultVersion! },
      hostReview: { contextId: "ctx", sourceFingerprint: await sourceFingerprint(cwd), ...hostReview } as never,
    });
    await completeDelegation(jobPath, output, undefined, evidence);
    return record(jobPath);
  }
  const workspaceRead = [
    { tool: "read_file", success: true, scope: "workspace" as const, outputDigest: "digest" },
  ] as NonNullable<NonNullable<StoredDelegation["hostReview"]>["toolEvidence"]>;
  async function accept(target: StoredDelegation, review: StoredDelegation) {
    const owner = manager();
    await owner.read(target.id);
    await owner.read(review.id);
    return owner.accept({
      jobId: target.id,
      resultVersion: target.resultVersion!,
      reviewJobId: review.id,
      reviewResultVersion: record(path.join(dir, `${review.id}.json`)).resultVersion!,
    } as never);
  }

  it("review_snapshot_required: a host review without a context id", async () => {
    const target = await implementation();
    const review = await reviewJob(
      target,
      { contextId: undefined as never },
      JSON.stringify({ verdict: "pass", evidence: ["read"] }),
      workspaceRead,
    );
    expect((await accept(target, review)).output).toBe(
      "acceptance_refused: Error: review_snapshot_required: An unchanged host review snapshot is required.",
    );
  });

  it("review_verdict_required: prose instead of a structured verdict", async () => {
    const target = await implementation();
    const review = await reviewJob(target, {}, "PASS - looks good", workspaceRead);
    expect((await accept(target, review)).output).toBe(
      'acceptance_refused: Error: review_verdict_required: Independent review must return only JSON {"verdict":"pass","evidence":["concrete findings"]}. Prose or a heading saying PASS is not a structured verdict.',
    );
  });

  it("a persisted artifactError makes the evidence incomplete", async () => {
    const target = await implementation();
    const review = await reviewJob(target, {}, JSON.stringify({ verdict: "pass", evidence: ["read"] }), workspaceRead);
    const targetPath = path.join(dir, `${target.id}.json`);
    fs.writeFileSync(targetPath, JSON.stringify({ ...record(targetPath), artifactError: "fixture" }));
    expect((await accept(target, review)).output).toBe(
      "acceptance_refused: Error: A background tool result could not be persisted; evidence is incomplete.",
    );
  });
});

describe("G6 council dossier reads", () => {
  it("refuses a running job and out-of-range dossier pages", async () => {
    seed("running-council", { kind: "council" });
    const owner = manager();
    expect(await owner.readToolArtifact("running-council", "report:findings.json", "v")).toEqual({
      success: true,
      output:
        "delegation_running: jobId=running-council is still running — you will be woken with its result on completion. No content is available yet; do not poll. If nothing else is pending, end the turn.",
    });
    const jobPath = seed("done-council");
    await completeDelegation(jobPath, "Council answer.");
    const version = record(jobPath).resultVersion!;
    expect(await owner.readToolArtifact("done-council", "report:findings.json", version, 0, 10)).toEqual({
      success: false,
      output: "artifact_refused: Error: Use offset>=0 and maxChars=256..24000.",
    });
    expect(await owner.readToolArtifact("done-council", "report:findings.json", version, -1)).toEqual({
      success: false,
      output: "artifact_refused: Error: Use offset>=0 and maxChars=256..24000.",
    });
    expect((await manager("intruder").readToolArtifact("done-council", "report:x", version)).output).toBe(
      "artifact_refused: Error: Artifact job is not owned by this session.",
    );
  });
});

describe("G7 waitResult", () => {
  it("cancels the job when the foreground wait is aborted and reports a missing job", async () => {
    const jobPath = seed("waited");
    const controller = new AbortController();
    controller.abort();
    expect(await manager().waitResult("waited", controller.signal)).toEqual({
      success: false,
      output: "Cancelled foreground wait for jobId=waited.",
    });
    expect(record(jobPath).status).toBe("cancelled");
    expect(await manager().waitResult("missing-job")).toEqual({
      success: false,
      output: "Owned jobId=missing-job could not be loaded.",
    });
  });

  it("returns the saved result once the job finishes", async () => {
    const jobPath = seed("finishing");
    const owner = manager();
    const waited = owner.waitResult("finishing");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await completeDelegation(jobPath, "Finished answer.");
    const result = await waited;
    expect(result.success).toBe(true);
    expect(result.output).toContain("Finished answer.");
    expect(result.output).toContain("Execution: complete");
  });
});

describe("G8 review artifact access", () => {
  it("refuses an ordinary review whose target has no tool manifest", async () => {
    const target = seed("plain-target");
    await completeDelegation(target, "No tools used.");
    const reviewPath = seed("plain-review", {
      agent: "verify",
      reviewOf: { jobId: "plain-target", resultVersion: record(target).resultVersion! },
      hostReview: { contextId: "ctx", sourceFingerprint: "fp" },
    });
    expect(
      await readReviewArtifact(reviewPath, { jobId: "plain-target", resultVersion: record(target).resultVersion! }),
    ).toEqual({ success: false, output: "artifact_refused: Error: Tool artifact manifest is missing or changed." });
  });
});

describe("G9 worker spawn", () => {
  it("spawns the detached child with the job file, batch flag and background environment", async () => {
    vi.stubEnv("MUONROI_BACKGROUND_CHILD", "0");
    const owner = manager();
    const receipt = await owner.startTask(
      { agent: "explore", description: "Spawn golden", prompt: "Look around" },
      {
        ...options,
        batchApi: true,
        workerApiKey: fixtureKey,
        workerProviderId: "fixture-provider",
        workerAuthMode: "api-key" as never,
      },
    );
    expect(receipt.success).toBe(true);
    const id = receipt.delegation!.id;
    const jobPath = path.join(dir, `${id}.json`);
    expect(cp.spawn).toHaveBeenCalledTimes(1);
    const [exe, argv, spawnOptions] = cp.spawn.mock.calls[0]! as [
      string,
      string[],
      Record<string, unknown> & { env: Record<string, string> },
    ];
    expect(exe).toBe(process.execPath);
    expect(argv.slice(-5)).toEqual(["--directory", cwd, "--background-task-file", jobPath, "--batch-api"]);
    expect(argv[0]).toBe(process.argv[1]);
    expect({ ...spawnOptions, env: undefined }).toEqual({
      cwd,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: undefined,
    });
    expect(spawnOptions.env).toMatchObject({
      MUONROI_BACKGROUND_CHILD: "1",
      MUONROI_MAX_TOKENS: "777",
      MUONROI_BACKGROUND_API_KEY: fixtureKey,
      MUONROI_BACKGROUND_PROVIDER: "fixture-provider",
      MUONROI_BACKGROUND_AUTH_MODE: "api-key",
    });
    expect(record(jobPath).pid).toBe(424242);
    expect(JSON.stringify(record(jobPath))).not.toContain(fixtureKey);
    expect(receipt.output!.split("\n").slice(1)).toEqual([
      "Agent: explore",
      "isolation=shared (no task file containment)",
      ...(await import("../../utils/background-jobs.js")).BACKGROUND_WAIT_GUIDANCE.split("\n"),
      `Use \`delegation_read("${id}")\` to retrieve the full result later.`,
    ]);
  });

  it("empty credential env keys when none are handed over; a spawn error fails the job", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 434343, unref() {} });
    cp.spawn.mockImplementation(() => child);
    const receipt = await manager().startTask({ agent: "explore", description: "Spawn error", prompt: "x" }, options);
    const env = (cp.spawn.mock.calls[0]![2] as { env: Record<string, string> }).env;
    expect([env.MUONROI_BACKGROUND_API_KEY, env.MUONROI_BACKGROUND_PROVIDER, env.MUONROI_BACKGROUND_AUTH_MODE]).toEqual(
      ["", "", ""],
    );
    expect((cp.spawn.mock.calls[0]![1] as string[]).includes("--batch-api")).toBe(false);
    const jobPath = path.join(dir, `${receipt.delegation!.id}.json`);
    child.emit("error", new Error("spawn ENOENT fixture"));
    for (let i = 0; i < 100 && record(jobPath).status === "running"; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(record(jobPath)).toMatchObject({ status: "error", error: "spawn ENOENT fixture" });
  });
});

describe("setPermissionMode (no other suite reaches it)", () => {
  it("updates only this owner's running non-council jobs", async () => {
    seed("w-run");
    seed("w-council", { kind: "council" });
    seed("w-done", { status: "complete" });
    seed("w-foreign", { parentSessionId: "someone-else" });
    expect(await manager().setPermissionMode("yolo")).toBe(1);
    expect(record(path.join(dir, "w-run.json")).permissionMode).toBe("yolo");
    for (const id of ["w-council", "w-done", "w-foreign"])
      expect(record(path.join(dir, `${id}.json`)).permissionMode).toBeUndefined();
    expect(await manager(null).setPermissionMode("safe")).toBe(0);
    expect(record(path.join(dir, "w-run.json")).permissionMode).toBe("yolo");
  });

  it("B1 (current behaviour): one wedged job lock rejects the whole call and later jobs keep the old mode", async () => {
    seed("a-wedged");
    seed("b-next");
    fs.writeFileSync(path.join(dir, "a-wedged.json.lock"), String(process.pid));
    await expect(manager().setPermissionMode("yolo")).rejects.toThrow(/withFileLock: timed out/);
    expect(record(path.join(dir, "b-next.json")).permissionMode).toBeUndefined();
  }, 30_000);
});

describe("B2 stale-delivery hydration (current behaviour)", () => {
  function delivered(id: string) {
    const jobPath = seed(id, {
      status: "complete",
      resultVersion: "v1",
      deliveredVersion: "v1",
      deliveredAt: "2026-01-01T00:00:00.000Z",
    });
    return jobPath;
  }
  it("control: a delivered, unacknowledged result is ACKed after three completed turns", async () => {
    const jobPath = delivered("stale-control");
    const owner = manager();
    const acked: string[][] = [];
    for (const turn of ["2026-02-01", "2026-02-02", "2026-02-03"])
      acked.push(await owner.acknowledgeProcessed(0, [], `${turn}T00:00:00.000Z`));
    expect(acked).toEqual([[], [], ["stale-control"]]);
    expect(record(jobPath).acknowledgedVersion).toBe("v1");
  });

  it("a failed first scan leaves the candidate set empty for the life of the manager", async () => {
    const jobPath = delivered("stale-lost");
    const owner = manager();
    const scan = vi.spyOn(owner as unknown as { jobPaths(): Promise<string[]> }, "jobPaths");
    scan.mockRejectedValueOnce(new Error("fixture scan failure"));
    const acked: string[][] = [];
    for (const turn of ["2026-02-01", "2026-02-02", "2026-02-03", "2026-02-04", "2026-02-05"])
      acked.push(await owner.acknowledgeProcessed(0, [], `${turn}T00:00:00.000Z`));
    expect(acked).toEqual([[], [], [], [], []]);
    expect(record(jobPath).deliveredTurnsSeen).toBeUndefined();
    expect(record(jobPath).acknowledgedVersion).toBeUndefined();
    // A fresh manager (next process) hydrates again and does sweep it.
    expect(await manager().acknowledgeProcessed(0, [], "2026-02-06T00:00:00.000Z")).toEqual([]);
    expect(record(jobPath).deliveredTurnsSeen).toBe(1);
  });
});

describe("loadDelegation", () => {
  it("names the missing job file", async () => {
    const missing = path.join(dir, "nope.json");
    await expect(loadDelegation(missing)).rejects.toThrow(`Delegation job not found: ${missing}`);
  });
});
