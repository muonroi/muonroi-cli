/**
 * Byte-exact text goldens for the delegation terminal artifact and the texts derived from it
 * (G10 of docs/superpowers/plans/2026-12-20-delegations-split.md): the rendered `.md`
 * (renderOutput, via completeDelegation / failDelegation), its resultVersion (sha256 of those
 * bytes), the completion notice (formatNotification, via consumeNotifications), the readResult
 * handling block + model view, and toDelegationRun (via list()). Landed before the split moved
 * any code; never edited afterwards.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = new Date("2026-12-20T08:00:00.000Z");

let home: string;
let cwd: string;
let dir: string;
let prevCliHome: string | undefined;
let prevInline: string | undefined;
let mod: typeof import("../delegations.js");

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-dl-text-"));
  cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  dir = path.join(
    home,
    ".muonroi-cli",
    "delegations",
    `project-${createHash("sha1").update(cwd).digest("hex").slice(0, 10)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  prevCliHome = process.env.MUONROI_CLI_HOME;
  prevInline = process.env.MUONROI_DELEGATION_INLINE_RESULT_CHARS;
  delete process.env.MUONROI_DELEGATION_INLINE_RESULT_CHARS;
  process.env.MUONROI_CLI_HOME = path.join(home, ".muonroi-cli");
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.resetModules();
  mod = await import("../delegations.js");
});

afterEach(() => {
  vi.useRealTimers();
  if (prevCliHome === undefined) delete process.env.MUONROI_CLI_HOME;
  else process.env.MUONROI_CLI_HOME = prevCliHome;
  if (prevInline === undefined) delete process.env.MUONROI_DELEGATION_INLINE_RESULT_CHARS;
  else process.env.MUONROI_DELEGATION_INLINE_RESULT_CHARS = prevInline;
  vi.resetModules();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function seed(id: string, overrides: Record<string, unknown> = {}): string {
  const record = {
    id,
    agent: "general",
    kind: "task",
    description: "Golden fixture job",
    prompt: "Do the golden thing",
    cwd,
    model: "fixture-model",
    sandboxMode: "off",
    maxToolRounds: 3,
    maxTokens: 100,
    status: "running",
    startedAt: "2026-12-20T07:00:00.000Z",
    outputPath: path.join(dir, `${id}.md`),
    parentSessionId: "main-golden",
    messagingProtocol: 1,
    ...overrides,
  };
  const jobPath = path.join(dir, `${id}.json`);
  fs.writeFileSync(jobPath, JSON.stringify(record, null, 2));
  return jobPath;
}

const manager = () =>
  new mod.DelegationManager(
    () => cwd,
    () => "main-golden",
  );
const norm = (text: string | undefined) =>
  String(text).split(dir).join("<DIR>").split(home).join("<HOME>").replace(/\\/g, "/");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const md = (id: string) => fs.readFileSync(path.join(dir, `${id}.md`), "utf8");
const stored = (id: string) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));

describe("delegation text goldens (G10)", () => {
  it("complete scoped worker with artifacts, written/conflict paths and a host review", async () => {
    const jobPath = seed("golden-amber-otter", {
      writeScope: ["src/a.ts", "src/b.ts"],
      writeScopeVersion: 1,
      hostReview: {
        contextId: "ctx-golden",
        sourceFingerprint: "fp-golden",
        toolEvidence: [
          { tool: "read_file", success: true, scope: "workspace", outputDigest: "d1" },
          { tool: "verification_run", success: false, exitCode: 1, resolvedPaths: ["src/a.test.ts"] },
        ],
        verdict: { verdict: "pass", evidence: ["looked fine"] },
        sourceUnchanged: true,
      },
    });
    await mod.saveDelegationToolResult(
      jobPath,
      "call-write-1",
      "write_file",
      { file_path: "src/a.ts", content: "x" },
      { success: true, output: "wrote" },
    );
    await mod.saveDelegationToolResult(
      jobPath,
      "call-edit-2",
      "edit_file",
      { file_path: "src/b.ts" },
      { success: false, output: `${(await import("../../tools/file-tracker.js")).STALE_FILE_WRITE_PREFIX} b.ts` },
    );
    await mod.saveDelegationToolResult(
      jobPath,
      "call-bash-3",
      "bash",
      { command: "ls" },
      { success: true },
      {
        modelId: "fixture-model",
        phase: "work",
      },
    );
    await mod.completeDelegation(jobPath, "Answer first sentence.Then more detail.\n\nSecond paragraph.");
    const rendered = md("golden-amber-otter");
    expect(stored("golden-amber-otter").resultVersion).toBe(sha(rendered));
    expect(rendered).toMatchInlineSnapshot(`
      "**Review blocked:** Host verification failed with exit code 1.
      # Answer first sentence.Then more detail.
      Answer first sentence.
      **ID:** golden-amber-otter
      **Agent:** general
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      **Write scope version:** 1
      **Write scope:** ["src/a.ts","src/b.ts"]
      **Host-recorded write paths:** ["src/a.ts"]
      **Writes refused after the file changed on disk:** ["src/b.ts"]
      **Host tool artifacts digest:** 12c725aca952aff7254f868a483e07fe32167135dcb454747015b9a0cd76b884
      Retrieve raw native tool results with delegation_read({id,toolCallId,resultVersion,offset,maxChars}).
      {"toolArtifacts":[{"toolCallId":"call-write-1","toolName":"write_file","fileName":"b0abefc369d82fed304c9895316d728fe39693de17fba735ac4f29adae427e37-fe61bd37770f82f77a9ac3c9d0486fa421bd4a08fb0423776ca8d24fd8211e1a.json","digest":"fe61bd37770f82f77a9ac3c9d0486fa421bd4a08fb0423776ca8d24fd8211e1a","bytes":143,"capturedAt":"2026-12-20T08:00:00.000Z"},{"toolCallId":"call-edit-2","toolName":"edit_file","fileName":"e6566aeb3f8c0b247cb3d9fc06185bc3570cbc4f7e0aa74e828183b91dbd90af-a9e88f2fbd2a2504613e692affaadb3cfea81c1a219e38cfb7325c4b12e5cf74.json","digest":"a9e88f2fbd2a2504613e692affaadb3cfea81c1a219e38cfb7325c4b12e5cf74","bytes":170,"capturedAt":"2026-12-20T08:00:00.000Z"},{"toolCallId":"call-bash-3","toolName":"bash","fileName":"1b20b47642dee8b8964a5587e21eaa01271dc1973b067b216d1f4f5ae1f7911f-b6323e7313e2f600d608573d1f008c0bcf5c277b382a32d35b952fe45d9af93f.json","digest":"b6323e7313e2f600d608573d1f008c0bcf5c277b382a32d35b952fe45d9af93f","bytes":153,"capturedAt":"2026-12-20T08:00:00.000Z"}]}
      **Prompt:** Golden fixture job
      ---
      Answer first sentence.Then more detail.

      Second paragraph.
      ## Host review evidence
      Host-collected native tool results. Static inspection does not establish executed tests. Source snapshot is not an OS sandbox.
      {
        "contextId": "ctx-golden",
        "sourceFingerprint": "fp-golden",
        "toolEvidence": [
          {
            "tool": "read_file",
            "success": true,
            "scope": "workspace",
            "outputDigest": "d1"
          },
          {
            "tool": "verification_run",
            "success": false,
            "exitCode": 1,
            "resolvedPaths": [
              "src/a.test.ts"
            ]
          }
        ],
        "verdict": {
          "verdict": "pass",
          "evidence": [
            "looked fine"
          ]
        },
        "sourceUnchanged": true
      }"
    `);

    const notices: string[] = [];
    const notes = await manager().consumeNotifications((n) => {
      notices.push(n.message);
    });
    expect(notes.map((n) => norm(n.message))).toMatchInlineSnapshot(`
      [
        "Background agent complete: \`golden-amber-otter\`
      jobId=golden-amber-otter
      resultVersion=ad0a17cbf624ebef9af6744a096a1d656f28da6db848c61afdc54cdbff4c6822
      Saved result: <DIR>/golden-amber-otter.md
      Review blocked: Host verification failed with exit code 1.
      Title: Answer first sentence.Then more detail.
      Summary: Answer first sentence.
      Writes refused after the file changed on disk: ["src/b.ts"]
      Host review evidence sha256=e7a35a00ae414ff6ea419e3396cda1a90b07fd067de1efea271f8d10a61115ff
      Raw worker evidence: delegation_read({"id":"golden-amber-otter","toolCallId":"call-write-1","resultVersion":"ad0a17cbf624ebef9af6744a096a1d656f28da6db848c61afdc54cdbff4c6822","offset":0,"maxChars":4000}). Use each toolCallId from the host manifest; resultVersion/digest are different identifiers.
      Result (complete, inline below; no delegation_read needed):
      <<<delegation-result
      [result chars 0-1363 of 1363; end of result]
      **Review blocked:** Host verification failed with exit code 1.
      # Answer first sentence.Then more detail.
      Answer first sentence.
      **ID:** golden-amber-otter
      **Agent:** general
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      **Write scope version:** 1
      **Write scope:** ["src/a.ts","src/b.ts"]
      **Host-recorded write paths:** ["src/a.ts"]
      **Writes refused after the file changed on disk:** ["src/b.ts"]
      **Host tool artifacts digest:** 12c725aca952aff7254f868a483e07fe32167135dcb454747015b9a0cd76b884
      Retrieve raw native tool results with delegation_read({id,toolCallId,resultVersion,offset,maxChars}).
      Host tool manifest (3 captured calls): call-write-1 write_file, call-edit-2 edit_file, call-bash-3 bash
      **Prompt:** Golden fixture job
      ---
      Answer first sentence.Then more detail.

      Second paragraph.
      ## Host review evidence
      Host-collected native tool results. Static inspection does not establish executed tests. Source snapshot is not an OS sandbox.
      [host proof summarized for the model — sha256=e7a35a00ae414ff6ea419e3396cda1a90b07fd067de1efea271f8d10a61115ff, 472 chars, host-verified; raw call output: delegation_read({id, toolCallId, resultVersion})]
      sourceUnchanged=true; verdict=pass (1 evidence items)
      toolEvidence (2): read_file 1 ok, verification_run 0 ok/1 failed
      verification_run:
        - exit=1 src/a.test.ts
      delegation-result>>>
      Delivery is not verification or acceptance of the worker's claims.",
      ]
    `);
    expect(notices.map(norm)).toEqual(notes.map((n) => norm(n.message)));

    const read = await manager().readResult("golden-amber-otter");
    expect(read.success).toBe(true);
    expect(norm(read.output)).toMatchInlineSnapshot(`
      "jobId=golden-amber-otter
      resultVersion=ad0a17cbf624ebef9af6744a096a1d656f28da6db848c61afdc54cdbff4c6822
      Saved result: <DIR>/golden-amber-otter.md
      Host review evidence sha256=e7a35a00ae414ff6ea419e3396cda1a90b07fd067de1efea271f8d10a61115ff
      Raw worker evidence: delegation_read({"id":"golden-amber-otter","toolCallId":"call-write-1","resultVersion":"ad0a17cbf624ebef9af6744a096a1d656f28da6db848c61afdc54cdbff4c6822","offset":0,"maxChars":4000}). Use each toolCallId from the host manifest; resultVersion/digest are different identifiers.
      Execution: complete
      Delivery: delivered
      Acknowledgement: pending
      Acceptance: unverified

      **Review blocked:** Host verification failed with exit code 1.
      # Answer first sentence.Then more detail.
      Answer first sentence.
      **ID:** golden-amber-otter
      **Agent:** general
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      **Write scope version:** 1
      **Write scope:** ["src/a.ts","src/b.ts"]
      **Host-recorded write paths:** ["src/a.ts"]
      **Writes refused after the file changed on disk:** ["src/b.ts"]
      **Host tool artifacts digest:** 12c725aca952aff7254f868a483e07fe32167135dcb454747015b9a0cd76b884
      Retrieve raw native tool results with delegation_read({id,toolCallId,resultVersion,offset,maxChars}).
      Host tool manifest (3 captured calls): call-write-1 write_file, call-edit-2 edit_file, call-bash-3 bash
      **Prompt:** Golden fixture job
      ---
      Answer first sentence.Then more detail.

      Second paragraph.
      ## Host review evidence
      Host-collected native tool results. Static inspection does not establish executed tests. Source snapshot is not an OS sandbox.
      [host proof summarized for the model — sha256=e7a35a00ae414ff6ea419e3396cda1a90b07fd067de1efea271f8d10a61115ff, 472 chars, host-verified; raw call output: delegation_read({id, toolCallId, resultVersion})]
      sourceUnchanged=true; verdict=pass (1 evidence items)
      toolEvidence (2): read_file 1 ok, verification_run 0 ok/1 failed
      verification_run:
        - exit=1 src/a.test.ts"
    `);

    expect(await manager().list()).toMatchInlineSnapshot(`
      [
        {
          "agent": "general",
          "deliveryStatus": "delivered",
          "description": "Golden fixture job",
          "effects": {
            "commands": 1,
            "edits": 2,
          },
          "id": "golden-amber-otter",
          "resultVersion": "ad0a17cbf624ebef9af6744a096a1d656f28da6db848c61afdc54cdbff4c6822",
          "status": "complete",
          "summary": "Answer first sentence.",
          "writeConflictPaths": [
            "src/b.ts",
          ],
          "writeScope": [
            "src/a.ts",
            "src/b.ts",
          ],
          "writeScopeVersion": 1,
          "writtenPaths": [
            "src/a.ts",
          ],
        },
      ]
    `);
  });

  it("rate-limited failure: rendered artifact, notice and run view", async () => {
    const jobPath = seed("golden-brisk-heron", { agent: "explore", kind: undefined });
    await mod.failDelegation(
      jobPath,
      "partial notes\n\nTask failed: HTTP 429: Rate limit reached, please try again later.",
      "",
      {
        failureKind: "rate-limited",
      },
    );
    const rendered = md("golden-brisk-heron");
    expect(stored("golden-brisk-heron").resultVersion).toBe(sha(rendered));
    expect(rendered).toMatchInlineSnapshot(`
      "# Golden fixture job
      Worker error; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      **ID:** golden-brisk-heron
      **Agent:** explore
      **Status:** error
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      Host failure type: rate-limit. The provider account is rate-limited (shared by every agent). Do not re-launch at once; wait for running workers or use another provider.
      Host failure observations: {"symptom":"rate-limit","action":"The provider account is rate-limited (shared by every agent). Do not re-launch at once; wait for running workers or use another provider.","rootCause":"not-established","capturedToolCalls":0,"mutationToolCalls":0,"commandToolCalls":0,"inspect":[]}
      Do not replay the original edit/command assignment. A failed worker can leave applied or partial changes; captured calls are not proof of success, rollback or current file contents. Read the raw captures using this jobId/resultVersion and the manifest toolCallIds, then inspect current files/diff before assigning only the remaining repair. In-flight or uncaptured effects remain unknown. Keep execution failed and acceptance unverified until fresh scoped verification succeeds.
      attemptedWritePaths (when present) names the files the worker's captured edit/write calls targeted — where to look first, not proof any change landed.
      A schema error does not establish prompt length or context overflow. Access denied does not identify a lock holder. A later successful worker establishes recovery for its own run, not a fix to the earlier root cause. Preserve the exact error and evidence limits; do not terminate external processes or clear shared caches to diagnose it.
      **Prompt:** Golden fixture job

      **Error:** Rate-limited by the provider account (HTTP 429) — this background agent could not get a request through. The limit is the account's budget, shared by the main agent and every background delegation. Do not re-launch it immediately: wait for running agents to finish, retry later, or launch fewer agents in parallel. Provider said: Task failed: HTTP 429: Rate limit reached, please try again later.
      ---
      Error: Rate-limited by the provider account (HTTP 429) — this background agent could not get a request through. The limit is the account's budget, shared by the main agent and every background delegation. Do not re-launch it immediately: wait for running agents to finish, retry later, or launch fewer agents in parallel. Provider said: Task failed: HTTP 429: Rate limit reached, please try again later."
    `);
    const notes = await manager().consumeNotifications(() => {});
    expect(notes.map((n) => norm(n.message))).toMatchInlineSnapshot(`
      [
        "Background agent failed: \`golden-brisk-heron\`
      jobId=golden-brisk-heron
      resultVersion=792be076ba1de8c2647a08bb90b424711c50338372765519edfe7aa0a7cd88d3
      Saved result: <DIR>/golden-brisk-heron.md
      Title: Golden fixture job
      Summary: Worker error; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      Error: Rate-limited by the provider account (HTTP 429) — this background agent could not get a request through. The limit is the account's budget, shared by the main agent and every background delegation. Do not re-launch it immediately: wait for running agents to finish, retry later, or launch fewer agents in parallel. Provider said: Task failed: HTTP 429: Rate limit reached, please try again later.
      Read the version-bound tool captures and current files before assigning only the remaining repair. Do not replay edits or infer that the root cause was fixed from a later success.
      Use \`delegation_read("golden-brisk-heron")\` to retrieve the full result.
      Delivery is not verification or acceptance of the worker's claims.",
      ]
    `);
    expect(norm((await manager().readResult("golden-brisk-heron")).output)).toMatchInlineSnapshot(`
      "jobId=golden-brisk-heron
      resultVersion=792be076ba1de8c2647a08bb90b424711c50338372765519edfe7aa0a7cd88d3
      Saved result: <DIR>/golden-brisk-heron.md
      Execution: error
      Delivery: delivered
      Acknowledgement: pending
      Acceptance: unverified

      # Golden fixture job
      Worker error; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      **ID:** golden-brisk-heron
      **Agent:** explore
      **Status:** error
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      Host failure type: rate-limit. The provider account is rate-limited (shared by every agent). Do not re-launch at once; wait for running workers or use another provider.
      Host failure observations: {"symptom":"rate-limit","action":"The provider account is rate-limited (shared by every agent). Do not re-launch at once; wait for running workers or use another provider.","rootCause":"not-established","capturedToolCalls":0,"mutationToolCalls":0,"commandToolCalls":0,"inspect":[]}
      Do not replay the original edit/command assignment. A failed worker can leave applied or partial changes; captured calls are not proof of success, rollback or current file contents. Read the raw captures using this jobId/resultVersion and the manifest toolCallIds, then inspect current files/diff before assigning only the remaining repair. In-flight or uncaptured effects remain unknown. Keep execution failed and acceptance unverified until fresh scoped verification succeeds.
      attemptedWritePaths (when present) names the files the worker's captured edit/write calls targeted — where to look first, not proof any change landed.
      A schema error does not establish prompt length or context overflow. Access denied does not identify a lock holder. A later successful worker establishes recovery for its own run, not a fix to the earlier root cause. Preserve the exact error and evidence limits; do not terminate external processes or clear shared caches to diagnose it.
      **Prompt:** Golden fixture job

      **Error:** Rate-limited by the provider account (HTTP 429) — this background agent could not get a request through. The limit is the account's budget, shared by the main agent and every background delegation. Do not re-launch it immediately: wait for running agents to finish, retry later, or launch fewer agents in parallel. Provider said: Task failed: HTTP 429: Rate limit reached, please try again later.
      ---
      Error: Rate-limited by the provider account (HTTP 429) — this background agent could not get a request through. The limit is the account's budget, shared by the main agent and every background delegation. Do not re-launch it immediately: wait for running agents to finish, retry later, or launch fewer agents in parallel. Provider said: Task failed: HTTP 429: Rate limit reached, please try again later."
    `);
    expect(await manager().list()).toMatchInlineSnapshot(`
      [
        {
          "agent": "explore",
          "deliveryStatus": "delivered",
          "description": "Golden fixture job",
          "effects": {
            "commands": 0,
            "edits": 0,
          },
          "failureKind": "rate-limited",
          "failureRecovery": {
            "action": "The provider account is rate-limited (shared by every agent). Do not re-launch at once; wait for running workers or use another provider.",
            "capturedToolCalls": 0,
            "commandToolCalls": 0,
            "inspect": [],
            "mutationToolCalls": 0,
            "rootCause": "not-established",
            "symptom": "rate-limit",
          },
          "id": "golden-brisk-heron",
          "resultVersion": "792be076ba1de8c2647a08bb90b424711c50338372765519edfe7aa0a7cd88d3",
          "status": "error",
          "summary": "Worker error; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.",
        },
      ]
    `);
  });

  it("budget-exhausted failure lists the first ten host-recorded writes", async () => {
    const writtenPaths = Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`);
    const jobPath = seed("golden-calm-ibis", { writtenPaths });
    await mod.failDelegation(jobPath, "Tool budget exhausted after 3 rounds.", "partial answer", {
      failureKind: "budget_exhausted" as never,
    });
    const rendered = md("golden-calm-ibis");
    expect(stored("golden-calm-ibis").resultVersion).toBe(sha(rendered));
    expect(rendered).toMatchInlineSnapshot(`
      "# Golden fixture job
      Worker error; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      **ID:** golden-calm-ibis
      **Agent:** general
      **Status:** error
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      Host failure observations: {"symptom":"unclassified","rootCause":"not-established","capturedToolCalls":0,"mutationToolCalls":0,"commandToolCalls":0,"inspect":[]}
      Do not replay the original edit/command assignment. A failed worker can leave applied or partial changes; captured calls are not proof of success, rollback or current file contents. Read the raw captures using this jobId/resultVersion and the manifest toolCallIds, then inspect current files/diff before assigning only the remaining repair. In-flight or uncaptured effects remain unknown. Keep execution failed and acceptance unverified until fresh scoped verification succeeds.
      attemptedWritePaths (when present) names the files the worker's captured edit/write calls targeted — where to look first, not proof any change landed.
      A schema error does not establish prompt length or context overflow. Access denied does not identify a lock holder. A later successful worker establishes recovery for its own run, not a fix to the earlier root cause. Preserve the exact error and evidence limits; do not terminate external processes or clear shared caches to diagnose it.
      **Host-recorded write paths:** ["src/file-0.ts","src/file-1.ts","src/file-2.ts","src/file-3.ts","src/file-4.ts","src/file-5.ts","src/file-6.ts","src/file-7.ts","src/file-8.ts","src/file-9.ts","src/file-10.ts","src/file-11.ts"]
      **Prompt:** Golden fixture job

      **Error:** Tool budget exhausted after 3 rounds.
      ---
      partial answer"
    `);
    const notes = await manager().consumeNotifications(() => {});
    expect(notes.map((n) => norm(n.message))).toMatchInlineSnapshot(`
      [
        "Background agent failed: \`golden-calm-ibis\`
      jobId=golden-calm-ibis
      resultVersion=71b002f28d5273830f886e3fc62b0460a54dca0d73b03dee48bbf1e869794093
      Saved result: <DIR>/golden-calm-ibis.md
      Title: Golden fixture job
      Summary: Worker error; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      Error: Tool budget exhausted after 3 rounds.
      failureKind=budget_exhausted
      Host-recorded writes before stop: ["src/file-0.ts","src/file-1.ts","src/file-2.ts","src/file-3.ts","src/file-4.ts","src/file-5.ts","src/file-6.ts","src/file-7.ts","src/file-8.ts","src/file-9.ts"] (+2 in the saved result)
      Read the version-bound tool captures and current files before assigning only the remaining repair. Do not replay edits or infer that the root cause was fixed from a later success.
      Use \`delegation_read("golden-calm-ibis")\` to retrieve the full result.
      Delivery is not verification or acceptance of the worker's claims.",
      ]
    `);
  });

  it("legacy failed record without recovery: readResult adds the recovery guidance", async () => {
    seed("golden-dusk-lark", {
      status: "error",
      error: "Background worker exited before saving a result.",
      completedAt: "2026-12-20T07:30:00.000Z",
    });
    fs.writeFileSync(path.join(dir, "golden-dusk-lark.md"), "legacy saved body\n");
    const read = await manager().readResult("golden-dusk-lark", false);
    expect(norm(read.output)).toMatchInlineSnapshot(`
      "jobId=golden-dusk-lark
      resultVersion=1355ef29ac322bca919db0b016c5ee2620ac830b90b31b4e528306d25cfef613
      Saved result: <DIR>/golden-dusk-lark.md
      Host failure observations: {"symptom":"unclassified","rootCause":"not-established","capturedToolCalls":0,"mutationToolCalls":0,"commandToolCalls":0,"inspect":[]}
      Do not replay the original edit/command assignment. A failed worker can leave applied or partial changes; captured calls are not proof of success, rollback or current file contents. Read the raw captures using this jobId/resultVersion and the manifest toolCallIds, then inspect current files/diff before assigning only the remaining repair. In-flight or uncaptured effects remain unknown. Keep execution failed and acceptance unverified until fresh scoped verification succeeds.
      attemptedWritePaths (when present) names the files the worker's captured edit/write calls targeted — where to look first, not proof any change landed.
      A schema error does not establish prompt length or context overflow. Access denied does not identify a lock holder. A later successful worker establishes recovery for its own run, not a fix to the earlier root cause. Preserve the exact error and evidence limits; do not terminate external processes or clear shared caches to diagnose it.
      Execution: error
      Delivery: pending
      Acknowledgement: pending
      Acceptance: unverified
      Helper: forward this jobId/resultVersion to main; main's host acknowledges it once a main turn processes the result.

      legacy saved body
      "
    `);
    expect(await manager().list()).toMatchInlineSnapshot(`
      [
        {
          "agent": "general",
          "deliveryStatus": "pending",
          "description": "Golden fixture job",
          "effects": {
            "commands": 0,
            "edits": 0,
          },
          "id": "golden-dusk-lark",
          "resultVersion": "1355ef29ac322bca919db0b016c5ee2620ac830b90b31b4e528306d25cfef613",
          "status": "error",
          "summary": "No summary available.",
        },
      ]
    `);
  });

  it("council trace with degraded steps, cost line and a legacy plan-review binding", async () => {
    const jobPath = seed("golden-eager-wren", {
      agent: "council",
      kind: "task",
      planReview: { planningRoot: path.join(cwd, ".planning"), inputsDigest: "inputs-golden", depth: "standard" },
      councilTrace: {
        degraded: [
          { phase: "panel_select", reason: "timeout", severity: "degraded" },
          { phase: "research_need", reason: "fallback", severity: "recovered" },
        ],
        cost: { usd: 0.97, inputTokens: 1000, cachedInputTokens: 410, outputTokens: 50, byPhase: {} },
        budgetStop: { atUsd: 2.6, budgetUsd: 2.5, skipped: ["closing_summary"] },
      },
    });
    await mod.completeDelegation(
      jobPath,
      'Council synthesis.\n```json\n{"verdict":"revise","concerns":["Missing rollback"],"evidence":["PLAN.md:3"]}\n```',
    );
    const rendered = md("golden-eager-wren");
    expect(stored("golden-eager-wren").resultVersion).toBe(sha(rendered));
    expect(rendered).toMatchInlineSnapshot(`
      "# Council synthesis.
      Council synthesis.
      **ID:** golden-eager-wren
      **Agent:** council
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      Council cost: $0.97 (cache 41%) — budget $2.50 exceeded at $2.60; skipped: closing_summary
      **Prompt:** Golden fixture job
      ---
      Council synthesis.
      \`\`\`json
      {"verdict":"revise","concerns":["Missing rollback"],"evidence":["PLAN.md:3"]}
      \`\`\`"
    `);
    const notes = await manager().consumeNotifications(() => {});
    expect(notes.map((n) => norm(n.message))).toMatchInlineSnapshot(`
      [
        "Background agent complete: \`golden-eager-wren\`
      jobId=golden-eager-wren
      resultVersion=e01855cb8d68964fbd27f01cc042eea40956168b5901f7139fb7e006dcdeea31
      Saved result: <DIR>/golden-eager-wren.md
      Title: Council synthesis.
      Summary: Council synthesis.
      Council DEGRADED: panel_select — leader control steps fell back to defaults (panel_select: timeout). Its verdict is not plan admission; completing it records a degraded review and a rerun is required.
      Council cost: $0.97 (cache 41%) — budget $2.50 exceeded at $2.60; skipped: closing_summary
      Use \`delegation_read("golden-eager-wren")\` to retrieve the full result.
      This is native Flow plan advice; Flow state has not been updated. Main must read report:findings.json and inspect the dossier evidence before requesting fixes. Then call flow_plan_review(action=complete, jobId, resultVersion, assessment, decisions) with accept/reject/resolved/defer for each current/prior open finding and supporting evidence. Stale plan/context is refused. Do not repeat action=start to collect a result.
      Delivery is not verification or acceptance of the worker's claims.",
      ]
    `);
    expect(norm((await manager().readResult("golden-eager-wren")).output)).toMatchInlineSnapshot(`
      "jobId=golden-eager-wren
      resultVersion=e01855cb8d68964fbd27f01cc042eea40956168b5901f7139fb7e006dcdeea31
      Saved result: <DIR>/golden-eager-wren.md
      Council DEGRADED: panel_select — leader control steps fell back to defaults (panel_select: timeout). Its verdict is not plan admission; completing it records a degraded review and a rerun is required.
      Council cost: $0.97 (cache 41%) — budget $2.50 exceeded at $2.60; skipped: closing_summary
      Legacy council: no durable dossier/participant trace. Inspect the existing captured tool manifest and exact bound plan; do not invent missing role or execution evidence.
      Legacy finding IDs for main adjudication: [{"id":"legacy-691c26a924ea0ed9","claim":"Missing rollback","severity":"blocking","status":"open","planReference":"Not supplied by legacy reviewer","evidenceKind":"plan-risk","evidence":["PLAN.md:3"],"reproduction":[],"closure":"Main must establish the relevant failure and minimal closure from the bound plan."}]
      Execution: complete
      Delivery: delivered
      Acknowledgement: pending
      Acceptance: unverified

      # Council synthesis.
      Council synthesis.
      **ID:** golden-eager-wren
      **Agent:** council
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      Council cost: $0.97 (cache 41%) — budget $2.50 exceeded at $2.60; skipped: closing_summary
      **Prompt:** Golden fixture job
      ---
      Council synthesis.
      \`\`\`json
      {"verdict":"revise","concerns":["Missing rollback"],"evidence":["PLAN.md:3"]}
      \`\`\`"
    `);
  });

  it("long result: partial inline notice and a paged read", async () => {
    process.env.MUONROI_DELEGATION_INLINE_RESULT_CHARS = "300";
    const jobPath = seed("golden-fair-moth", { agent: "explore", kind: undefined });
    const body = Array.from({ length: 30 }, (_, i) => `Line ${i} of the long golden answer.`).join("\n");
    await mod.completeDelegation(jobPath, body);
    const rendered = md("golden-fair-moth");
    expect(stored("golden-fair-moth").resultVersion).toBe(sha(rendered));
    const notes = await manager().consumeNotifications(() => {});
    expect(notes.map((n) => norm(n.message))).toMatchInlineSnapshot(`
      [
        "Background agent complete: \`golden-fair-moth\`
      jobId=golden-fair-moth
      resultVersion=68df4e7de4fd333d58a369b0ca4787a6d8c56ca17332928ef462d543371cceee
      Saved result: <DIR>/golden-fair-moth.md
      Title: Line 0 of the long golden answer.
      Summary: Line 0 of the long golden answer.
      Result (first part inline below; read only the remainder via the next-page delegation_read it names):
      <<<delegation-result
      [result chars 0-300 of 1287; next page: delegation_read({"id":"golden-fair-moth","offset":300,"maxChars":300})]
      # Line 0 of the long golden answer.
      Line 0 of the long golden answer.
      **ID:** golden-fair-moth
      **Agent:** explore
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      **Prompt:** Golden fixture job
      ---
      Line 0 of the long golden answer.
      Line 1 of the long
      delegation-result>>>
      Delivery is not verification or acceptance of the worker's claims.",
      ]
    `);
    const paged = await manager().readResult("golden-fair-moth", true, { offset: 100, maxChars: 256 });
    expect(norm(paged.output)).toMatchInlineSnapshot(`
      "jobId=golden-fair-moth
      resultVersion=68df4e7de4fd333d58a369b0ca4787a6d8c56ca17332928ef462d543371cceee
      Saved result: <DIR>/golden-fair-moth.md
      Execution: complete
      Delivery: delivered
      Acknowledgement: pending
      Acceptance: unverified

      [result chars 100-356 of 1287; next page: delegation_read({"id":"golden-fair-moth","offset":356,"maxChars":256})]
      nt:** explore
      **Status:** complete
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      **Prompt:** Golden fixture job
      ---
      Line 0 of the long golden answer.
      Line 1 of the long golden answer.
      Line 2 of the long golden answer.
      Line 3"
    `);
  });

  it("cancelled job with inline delivery disabled", async () => {
    process.env.MUONROI_DELEGATION_INLINE_RESULT_CHARS = "0";
    const jobPath = seed("golden-glad-newt", { agent: "explore", kind: undefined });
    await mod.failDelegation(jobPath, "Cancelled by user.", "", { cancelled: true });
    const rendered = md("golden-glad-newt");
    expect(stored("golden-glad-newt").resultVersion).toBe(sha(rendered));
    expect(rendered).toMatchInlineSnapshot(`
      "# Golden fixture job
      Worker cancelled; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      **ID:** golden-glad-newt
      **Agent:** explore
      **Status:** cancelled
      **Started:** 2026-12-20T07:00:00.000Z
      **Completed:** 2026-12-20T08:00:00.000Z
      Host failure observations: {"symptom":"unclassified","rootCause":"not-established","capturedToolCalls":0,"mutationToolCalls":0,"commandToolCalls":0,"inspect":[]}
      Do not replay the original edit/command assignment. A failed worker can leave applied or partial changes; captured calls are not proof of success, rollback or current file contents. Read the raw captures using this jobId/resultVersion and the manifest toolCallIds, then inspect current files/diff before assigning only the remaining repair. In-flight or uncaptured effects remain unknown. Keep execution failed and acceptance unverified until fresh scoped verification succeeds.
      attemptedWritePaths (when present) names the files the worker's captured edit/write calls targeted — where to look first, not proof any change landed.
      A schema error does not establish prompt length or context overflow. Access denied does not identify a lock holder. A later successful worker establishes recovery for its own run, not a fix to the earlier root cause. Preserve the exact error and evidence limits; do not terminate external processes or clear shared caches to diagnose it.
      **Prompt:** Golden fixture job

      **Error:** Cancelled by user.
      ---
      Error: Cancelled by user."
    `);
    const notes = await manager().consumeNotifications(() => {});
    expect(notes.map((n) => norm(n.message))).toMatchInlineSnapshot(`
      [
        "Background agent cancelled: \`golden-glad-newt\`
      jobId=golden-glad-newt
      resultVersion=8db752445e3dbf594458f527882b1ca0e7941acb17f2521cb0d56ebbd0eb177b
      Saved result: <DIR>/golden-glad-newt.md
      Title: Golden fixture job
      Summary: Worker cancelled; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.
      Error: Cancelled by user.
      Read the version-bound tool captures and current files before assigning only the remaining repair. Do not replay edits or infer that the root cause was fixed from a later success.
      Use \`delegation_read("golden-glad-newt")\` to retrieve the full result.
      Delivery is not verification or acceptance of the worker's claims.",
      ]
    `);
    expect(await manager().list()).toMatchInlineSnapshot(`
      [
        {
          "agent": "explore",
          "deliveryStatus": "delivered",
          "description": "Golden fixture job",
          "effects": {
            "commands": 0,
            "edits": 0,
          },
          "failureRecovery": {
            "capturedToolCalls": 0,
            "commandToolCalls": 0,
            "inspect": [],
            "mutationToolCalls": 0,
            "rootCause": "not-established",
            "symptom": "unclassified",
          },
          "id": "golden-glad-newt",
          "resultVersion": "8db752445e3dbf594458f527882b1ca0e7941acb17f2521cb0d56ebbd0eb177b",
          "status": "cancelled",
          "summary": "Worker cancelled; 0 captured tool results, 0 edit/write calls, 0 command calls. Effects require reconciliation; no completion accepted.",
        },
      ]
    `);
  });
});
