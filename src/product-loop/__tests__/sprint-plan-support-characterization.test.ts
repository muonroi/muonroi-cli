/**
 * sprint-plan-support-characterization.test.ts — pins the CURRENT behaviour of
 * the sprint-plan helpers (regions F+G of sprint-runner.ts) before they move
 * out (P1 split, Task 2). Coverage at 2a861175 left these paths unexercised:
 * the plan read error path, the deferral-scan error path, the missing-target
 * cap, a non-Error thrown value in the error adherence record, and a task the
 * reviewer gave no verdict for / an empty evidence string.
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskVerdict } from "../plan-adherence-review.js";
import type { SprintPlanArtifact, SprintPlanTask } from "../sprint-plan-artifact.js";
import {
  applyTaskVerdictsToPlanArtifact,
  buildErrorAdherenceRecord,
  computeMissingPlanTargets,
  detectExistingPlanTargets,
  extractDeferredTargetPaths,
  readPersistedSprintPlan,
} from "../sprint-runner.js";

async function mktmp(): Promise<string> {
  const dir = path.join(os.tmpdir(), `sprint-plan-char-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

describe("readPersistedSprintPlan — read error path", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mktmp();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("returns '' and logs when the plan path exists but cannot be read as a file", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A directory passes existsSync but readFile rejects (EISDIR).
    await expect(readPersistedSprintPlan(dir)).resolves.toBe("");
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^\\[sprint-runner\\] readPersistedSprintPlan failed for ${dir.replace(/[\\.]/g, "\\$&")}: `),
    );
  });
});

describe("extractDeferredTargetPaths — error path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns [] and logs instead of throwing on a non-string synthesis", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(extractDeferredTargetPaths(undefined as unknown as string)).toEqual([]);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0]?.[0])).toMatch(/^\[sprint-runner\] extractDeferredTargetPaths failed: /);
  });
});

describe("plan target caps", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mktmp();
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const plan = "Create src/a/one.ts, src/a/two.ts and src/a/three.ts.";

  it("computeMissingPlanTargets stops at the cap, in plan order", async () => {
    expect(await computeMissingPlanTargets(plan, cwd)).toEqual(["src/a/one.ts", "src/a/two.ts", "src/a/three.ts"]);
    expect(await computeMissingPlanTargets(plan, cwd, 2)).toEqual(["src/a/one.ts", "src/a/two.ts"]);
    expect(await computeMissingPlanTargets(plan, cwd, 1)).toEqual(["src/a/one.ts"]);
  });

  it("detectExistingPlanTargets stops at the cap, in plan order", async () => {
    await fs.mkdir(path.join(cwd, "src/a"), { recursive: true });
    for (const f of ["one.ts", "two.ts", "three.ts"]) await fs.writeFile(path.join(cwd, "src/a", f), "x", "utf8");
    expect(await detectExistingPlanTargets(plan, cwd, 2)).toEqual(["src/a/one.ts", "src/a/two.ts"]);
  });
});

describe("buildErrorAdherenceRecord — thrown value", () => {
  it("stringifies a non-Error thrown value into errorMessage", () => {
    const record = buildErrorAdherenceRecord({
      sprintN: 3,
      runId: "run-x",
      startedAt: "2026-01-01T00:00:00.000Z",
      error: { code: 7 },
    });
    expect(record).toMatchObject({
      version: 1,
      sprintN: 3,
      runId: "run-x",
      enabled: true,
      rounds: [],
      finalVerdict: false,
      residualDeviations: [],
      stopReason: "error",
      startedAt: "2026-01-01T00:00:00.000Z",
      errorMessage: "[object Object]",
    });
    expect(buildErrorAdherenceRecord({ sprintN: 1, runId: "r", startedAt: "s", error: "boom" }).errorMessage).toBe(
      "boom",
    );
    expect(
      buildErrorAdherenceRecord({ sprintN: 1, runId: "r", startedAt: "s", error: new Error("bad") }).errorMessage,
    ).toBe("bad");
  });
});

describe("applyTaskVerdictsToPlanArtifact — partial verdicts", () => {
  const task = (id: string, extra: Partial<SprintPlanTask> = {}): SprintPlanTask => ({
    id,
    title: `Task ${id}`,
    doneCriterion: "works",
    dependsOn: [],
    targetFiles: [`src/${id}.ts`],
    targetDirs: [],
    status: "pending",
    ...extra,
  });
  const artifact = (): SprintPlanArtifact => ({
    version: 1,
    sprintN: 2,
    runId: "run-v",
    planHash: "hash-1",
    source: "structured",
    outcome: { goal: "g", acceptance: [] },
    tasks: [task("t1", { evidence: "old evidence" }), task("t2", { evidence: "kept" }), task("t3")],
    notes: ["existing note"],
  });

  it("leaves a task with no verdict untouched (same object) and falls back to prior evidence on ''", () => {
    const input = artifact();
    const verdicts: TaskVerdict[] = [
      { taskId: "t1", title: "Task t1", done: true, evidence: "", touchedTargets: true },
      { taskId: "t3", title: "Task t3", done: false, evidence: "", deviation: "skipped", touchedTargets: null },
    ];
    const out = applyTaskVerdictsToPlanArtifact(input, verdicts);

    // t2 had no verdict: returned as the very same object.
    expect(out.tasks[1]).toBe(input.tasks[1]);
    // Empty verdict evidence keeps the task's prior evidence.
    expect(out.tasks[0]).toEqual({ ...input.tasks[0], status: "done", evidence: "old evidence", touchedTargets: true });
    // No prior evidence either: the key is present with value undefined.
    expect(out.tasks[2]).toEqual({
      ...input.tasks[2],
      status: "pending",
      evidence: undefined,
      touchedTargets: null,
      deviation: "skipped",
    });
    expect("evidence" in (out.tasks[2] ?? {})).toBe(true);
    expect(out.planHash).toBe("hash-1");
    expect(out.notes).toEqual(["existing note"]);
    // The input is not mutated.
    expect(input.tasks[0]?.status).toBe("pending");
  });

  it("adds a note (without mutating the input notes) when a done task touched none of its targets", () => {
    const input = artifact();
    const out = applyTaskVerdictsToPlanArtifact(input, [
      { taskId: "t2", title: "Task t2", done: true, evidence: "new", touchedTargets: false },
    ]);
    expect(out.tasks[1]).toMatchObject({ status: "done", evidence: "new", touchedTargets: false });
    expect(out.tasks[1]).not.toHaveProperty("deviation");
    expect(out.notes).toEqual([
      "existing note",
      "Task t2 was marked done by the plan-adherence reviewer, but its declared target(s) were not touched in the diff.",
    ]);
    expect(input.notes).toEqual(["existing note"]);
  });
});
