/**
 * F3 — every branch where task-aware panel selection keeps the default roster
 * reports a `panel_select` entry; a usable selection and a too-small pool (no
 * leader call made) report nothing.
 */
import { describe, expect, it, vi } from "vitest";
import { selectTaskAwarePanel } from "../panel-select.js";
import type { CouncilDegradedStep, CouncilLLM } from "../types.js";

const POOL = [
  { model: "m-a", description: "a" },
  { model: "m-b", description: "b" },
  { model: "m-c", description: "c" },
];

async function select(generate: () => Promise<string>, pool = POOL) {
  const degraded: CouncilDegradedStep[] = [];
  const llm = { generate: vi.fn(generate) } as unknown as CouncilLLM;
  const gen = selectTaskAwarePanel({
    topic: "t",
    pool,
    leaderModelId: "leader",
    llm,
    onDegraded: (step) => degraded.push(step),
  });
  let r = await gen.next();
  while (!r.done) r = await gen.next();
  return { roster: r.value, degraded };
}

describe("F3 — selectTaskAwarePanel degraded reporting", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});

  it("leader call throws → panel_select with the provider message", async () => {
    const { roster, degraded } = await select(async () => {
      throw new Error("insufficient_quota");
    });
    expect(roster).toBeNull();
    expect(degraded).toEqual([
      { phase: "panel_select", reason: expect.stringContaining("insufficient_quota"), severity: "degraded" },
    ]);
  });

  it("no JSON object → panel_select", async () => {
    const { roster, degraded } = await select(async () => "I pick the best ones");
    expect(roster).toBeNull();
    expect(degraded.map((d) => d.phase)).toEqual(["panel_select"]);
  });

  it("malformed JSON → panel_select", async () => {
    const { roster, degraded } = await select(async () => '{"members": [ {"model": }');
    expect(roster).toBeNull();
    expect(degraded.map((d) => d.phase)).toEqual(["panel_select"]);
  });

  it("fewer than two valid ids → panel_select", async () => {
    const { roster, degraded } = await select(async () => '{"members":[{"model":"m-a"},{"model":"invented"}]}');
    expect(roster).toBeNull();
    expect(degraded).toEqual([
      { phase: "panel_select", reason: expect.stringContaining("1 valid"), severity: "degraded" },
    ]);
  });

  it("usable selection → no entry", async () => {
    const { roster, degraded } = await select(async () => '{"members":[{"model":"m-a"},{"model":"m-c"}]}');
    expect(roster?.map((r) => r.model)).toEqual(["m-a", "m-c"]);
    expect(degraded).toEqual([]);
  });

  it("pool below two (no leader call) → no entry", async () => {
    const { roster, degraded } = await select(async () => "", POOL.slice(0, 1));
    expect(roster).toBeNull();
    expect(degraded).toEqual([]);
  });
});
