/**
 * F3c — /council inspect shows the DEGRADED marker of a stored [Council Memory] record,
 * from the same helper the live summary and the digest use.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

let rows: Array<{ role: string; message_json: string; seq: number; created_at: string }> = [];
vi.mock("../../../storage/db.js", () => ({
  getDatabase: () => ({ prepare: () => ({ all: () => rows }) }),
}));

import { handleCouncilInspectSlash } from "../council-inspect.js";

function memoryRow(extra: Record<string, unknown>) {
  const record = {
    topic: "t",
    participants: [{ role: "implement", model: "m-a" }],
    finalPositions: [{ role: "implement", position: "p" }],
    synthesis: "synth",
    stats: { calls: 3, durationMs: 1000, phases: [] },
    timestamp: "2026-12-17T00:00:00Z",
    ...extra,
  };
  return {
    role: "system",
    message_json: JSON.stringify({ content: `[Council Memory] ${JSON.stringify(record)}` }),
    seq: 1,
    created_at: "2026-12-17",
  };
}

describe("council-inspect DEGRADED line", () => {
  beforeEach(() => {
    rows = [];
  });

  it("shows DEGRADED: <degrading phases> and not the recovered ones", async () => {
    rows = [
      memoryRow({
        degraded: [
          { phase: "panel_select", reason: "x", severity: "degraded" },
          { phase: "research_need", reason: "y", severity: "recovered" },
        ],
      }),
    ];
    const out = await handleCouncilInspectSlash(["s1"], {} as never);
    expect(out).toContain("DEGRADED: panel_select");
    expect(out).not.toContain("DEGRADED: panel_select, research_need");
  });

  it("shows no DEGRADED line for a healthy or pre-F3 record", async () => {
    rows = [memoryRow({ degraded: [] })];
    expect(await handleCouncilInspectSlash(["s1"], {} as never)).not.toContain("DEGRADED");
    rows = [memoryRow({})];
    expect(await handleCouncilInspectSlash(["s1"], {} as never)).not.toContain("DEGRADED");
  });
});
