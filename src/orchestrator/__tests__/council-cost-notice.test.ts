/**
 * FC3 — a detached council job's result says what the council cost: one
 * `Council cost: $X.XX (cache Y%)` line in the result file main reads, in the
 * dossier README, and (with the budget stop, when optional work was skipped) in
 * the completion notice.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CouncilMemoryRecord } from "../../council/types.js";
import { readCouncilReport } from "../council-report.js";
import {
  completeDelegation,
  loadDelegation,
  type StoredDelegation,
  saveDelegationCouncilTrace,
} from "../delegations.js";

let dir: string;
let job: string;
const synthesis = "Council synthesis text.";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "council-cost-notice-"));
  job = join(dir, "fixture.json");
  const record: StoredDelegation = {
    id: "fixture",
    agent: "council",
    kind: "council",
    status: "running",
    model: "fixture-model",
    description: "Council topic",
    prompt: "",
    cwd: dir,
    sandboxMode: "off",
    maxToolRounds: 3,
    maxTokens: 2000,
    startedAt: new Date().toISOString(),
    outputPath: join(dir, "fixture.md"),
    parentSessionId: "owner",
    council: { topic: "T", reason: "R", context: "C", outputContract: "free" },
  };
  writeFileSync(job, JSON.stringify(record));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const trace = (extra: Partial<CouncilMemoryRecord> = {}): CouncilMemoryRecord =>
  ({
    topic: "T",
    participants: [],
    degraded: [],
    cost: {
      usd: 0.97,
      inputTokens: 1000,
      cachedInputTokens: 410,
      outputTokens: 50,
      byPhase: { research: { usd: 0.35, calls: 1 } },
    },
    ...extra,
  }) as unknown as CouncilMemoryRecord;

describe("detached council result carries the council's cost", () => {
  it("puts `Council cost: $X.XX (cache Y%)` in the result file, the dossier README and participants.json", async () => {
    await saveDelegationCouncilTrace(job, trace());
    await completeDelegation(job, synthesis);
    const record = await loadDelegation(job);
    expect(readFileSync(record.outputPath, "utf8")).toContain("Council cost: $0.97 (cache 41%)");
    expect(readCouncilReport(job, record, "README.md")).toContain("Council cost: $0.97 (cache 41%)");
    expect(JSON.parse(readCouncilReport(job, record, "participants.json")).cost.usd).toBe(0.97);
  });

  it("names the budget stop in the same line", async () => {
    await saveDelegationCouncilTrace(
      job,
      trace({ budgetStop: { atUsd: 2.61, budgetUsd: 2.5, skipped: ["mid_research", "round_extension"] } }),
    );
    await completeDelegation(job, synthesis);
    const record = await loadDelegation(job);
    expect(readFileSync(record.outputPath, "utf8")).toContain(
      "Council cost: $0.97 (cache 41%) — budget $2.50 exceeded at $2.61; skipped: mid_research, round_extension",
    );
  });

  it("adds nothing when the trace has no cost (legacy / no trace)", async () => {
    await completeDelegation(job, synthesis);
    const record = await loadDelegation(job);
    expect(readFileSync(record.outputPath, "utf8")).not.toContain("Council cost:");
  });
});
