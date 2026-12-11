import { describe, expect, it } from "vitest";
import { formatPromptBreakdown, summarizePreparedRow } from "../cost-forensics.js";
import type { PreparedRequestRow } from "../forensics-diagnostics.js";

const tool = (name: string, d: number, s: number) => ({
  name,
  descriptionChars: d,
  inputSchemaChars: s,
  totalChars: name.length + d + s,
});

const row: PreparedRequestRow = {
  id: 7,
  sessionId: "s1",
  stepNumber: 2,
  requestPhase: "step",
  tools: Array.from({ length: 12 }, (_, i) => tool(`t${i}`, i * 10, i)),
  numbers: {
    systemChars: 1000,
    systemContractChars: 100,
    systemNativeChars: 200,
    systemModeChars: 50,
    systemCustomChars: 300,
    systemSkillsChars: 10,
    systemSubagentsChars: 0,
    taskContextChars: 40,
  },
};

describe("prompt-breakdown formatter", () => {
  it("summarizes totals, top-10 and derived prefix/suffix", () => {
    const s = summarizePreparedRow(row);
    expect(s.toolTotalChars).toBe(row.tools.reduce((n, t) => n + (t.totalChars ?? 0), 0));
    expect(s.top10).toHaveLength(10);
    expect(s.top10[0]?.name).toBe("t11");
    expect(s.staticPrefixChars_derived).toBe(660);
    expect(s.dynamicSuffixChars_derived).toBe(340);
    expect(s.system.workingContextChars).toBeNull();
  });

  it("prints n/a for unrecorded blocks and lists row id, step, tool names", () => {
    const text = formatPromptBreakdown("s1", [row]);
    expect(text).toContain("row id=7 step=2");
    expect(text).toContain("tool names: t0, t1");
    expect(text).toContain("workingContextChars: n/a");
  });
});
