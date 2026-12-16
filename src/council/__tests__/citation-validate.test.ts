/**
 * S1c / R29 — a cheaper grounding-verify model must not inflate council
 * confidence with fabricated citations. Every `[CONFIRMED via <file>:<line>]` /
 * `[REFUTED via …]` tag is checked against the repo (file exists under the
 * council cwd, line within the file's length) before the output counts toward
 * evidence density / tagged claims or is fed to the evaluation and synthesis.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_CHECKED_CITATIONS, validateGroundingCitations } from "../citation-validate.js";
import { countCitations } from "../debate.js";

let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "s1c-cite-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "real.ts"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
  writeFileSync(join(cwd, "Dockerfile"), "FROM x\nRUN y\n");
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe("validateGroundingCitations", () => {
  it("keeps a real citation and drops a fabricated one (not counted, not fed)", () => {
    const out =
      "## Grounding Check\n" +
      "- real claim [CONFIRMED via src/real.ts:5]\n" +
      "- fabricated file [CONFIRMED via src/ghost.ts:3]\n" +
      "- unchecked [UNVERIFIED]";
    const v = validateGroundingCitations(out, cwd);
    expect(v.verifiedRows).toEqual(["- real claim [CONFIRMED via src/real.ts:5]"]);
    expect(countCitations(v.text)).toBe(1);
    expect(v.text).toContain("[UNVERIFIED]");
    expect(v.text).not.toContain("ghost.ts");
    expect(v.dropped).toEqual([expect.objectContaining({ citation: "src/ghost.ts:3" })]);
  });

  it("drops a real file cited past its last line", () => {
    const v = validateGroundingCitations("- off the end [REFUTED via src/real.ts:999]", cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped[0]).toMatchObject({ citation: "src/real.ts:999", reason: expect.stringContaining("10 lines") });
  });

  it("accepts line ranges, #L anchors, backticks, file-only and extensionless files", () => {
    const out = [
      "- a [CONFIRMED via src/real.ts:2-4]",
      "- b [REFUTED via `src/real.ts#L7`]",
      "- c [CONFIRMED via src/real.ts]",
      "- d [CONFIRMED via Dockerfile:2]",
      "- e [CONFIRMED via ./src/real.ts:10]",
    ].join("\n");
    const v = validateGroundingCitations(out, cwd);
    expect(v.verifiedRows).toHaveLength(5);
    expect(v.dropped).toEqual([]);
  });

  it("drops URLs (not checkable offline), paths escaping the cwd and line 0", () => {
    const out = [
      "- web [CONFIRMED via https://example.com/docs]",
      "- escape [CONFIRMED via ../outside.ts:1]",
      "- zero [CONFIRMED via src/real.ts:0]",
    ].join("\n");
    const v = validateGroundingCitations(out, cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped.map((d) => d.citation)).toEqual(["https://example.com/docs", "../outside.ts:1", "src/real.ts:0"]);
  });

  it("a row with one bad citation among several is dropped whole", () => {
    const v = validateGroundingCitations("- mixed [CONFIRMED via src/real.ts:1, src/ghost.ts:2]", cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped).toHaveLength(1);
  });

  it("bounded: citations past the cap are not checked and not counted", () => {
    const rows = Array.from(
      { length: MAX_CHECKED_CITATIONS + 3 },
      (_, i) => `- claim ${i} [CONFIRMED via src/real.ts:${(i % 10) + 1}]`,
    );
    const v = validateGroundingCitations(rows.join("\n"), cwd);
    expect(v.verifiedRows).toHaveLength(MAX_CHECKED_CITATIONS);
    expect(v.dropped).toHaveLength(3);
    expect(v.dropped[0]!.reason).toContain("cap");
  });

  it("text without any tag passes through unchanged", () => {
    const out = "## Grounding Check\n- nothing verifiable [UNVERIFIED]";
    const v = validateGroundingCitations(out, cwd);
    expect(v.text).toBe(out);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped).toEqual([]);
  });
});
