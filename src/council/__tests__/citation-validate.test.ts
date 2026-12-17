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
import {
  formatVerifiedEvidence,
  MAX_CHECKED_CITATIONS,
  normalizeCitationTarget,
  validateGroundingCitations,
} from "../citation-validate.js";
import { countCitations } from "../debate.js";

let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "s1c-cite-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "real.ts"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
  writeFileSync(join(cwd, "Dockerfile"), "FROM x\nRUN y\n");
  mkdirSync(join(cwd, "src", "council"), { recursive: true });
  writeFileSync(join(cwd, "src", "council", "debate.ts"), Array.from({ length: 30 }, (_, i) => `// ${i}`).join("\n"));
  mkdirSync(join(cwd, "a"), { recursive: true });
  mkdirSync(join(cwd, "b"), { recursive: true });
  writeFileSync(join(cwd, "a", "dup.ts"), "x\n");
  writeFileSync(join(cwd, "b", "dup.ts"), "y\n");
  // Hidden and vendored dirs are never searched for a basename.
  mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", "pkg", "debate.ts"), "z\n");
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

  it("drops paths escaping the cwd and line 0", () => {
    const out = ["- escape [CONFIRMED via ../outside.ts:1]", "- zero [CONFIRMED via src/real.ts:0]"].join("\n");
    const v = validateGroundingCitations(out, cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped.map((d) => d.citation)).toEqual(["../outside.ts:1", "src/real.ts:0"]);
  });

  // Fix round 1, I3 — URL rows are kept as a separate, uncounted class.
  it("URL-only rows become unchecked web evidence: fed, never counted", () => {
    const out = [
      "- docs say X [CONFIRMED via https://example.com/docs]",
      "- tool-prefixed url [REFUTED via web_fetch:https://example.com/api]",
      "- file and url [CONFIRMED via src/real.ts:2, https://example.com/x]",
    ].join("\n");
    const v = validateGroundingCitations(out, cwd);
    expect(v.webRows).toEqual([
      "- docs say X [CONFIRMED via https://example.com/docs]",
      "- tool-prefixed url [REFUTED via web_fetch:https://example.com/api]",
    ]);
    // Counted only through the checked file citation.
    expect(v.verifiedRows).toEqual(["- file and url [CONFIRMED via src/real.ts:2, https://example.com/x]"]);
    expect(countCitations(v.text)).toBe(1);
    expect(v.dropped).toEqual([]);
    const body = formatVerifiedEvidence(v)!;
    expect(body).toContain("Unchecked web evidence");
    expect(body).toContain("https://example.com/api");
    expect(body.indexOf("src/real.ts:2")).toBeLessThan(body.indexOf("Unchecked web evidence"));
  });

  it("formatVerifiedEvidence is undefined when nothing survives", () => {
    expect(
      formatVerifiedEvidence(validateGroundingCitations("- x [CONFIRMED via src/ghost.ts:1]", cwd)),
    ).toBeUndefined();
  });

  // Fix round 1, I2 — the shapes councils actually emit (prompts.ts mandates `<tool>:<evidence>`).
  it.each([
    ["tool prefix + range", "read_file:src/council/debate.ts:10-20"],
    ["bare basename (unique)", "debate.ts:10"],
    ["inner backticks", "`src/council/debate.ts`:10"],
    ["'line N'", "src/council/debate.ts line 10"],
    ["', lines N-M'", "src/council/debate.ts, lines 3-9"],
    ["trailing parenthetical", "src/council/debate.ts:10 (read_file)"],
    ["tool prefix + basename", "grep:debate.ts:12"],
    ["partial path suffix", "council/debate.ts:10"],
    ["#L anchor", "src/council/debate.ts#L10"],
    ["line:col", "src/council/debate.ts:10:3"],
  ])("accepts %s: %s", (_label, target) => {
    const v = validateGroundingCitations(`- claim [CONFIRMED via ${target}]`, cwd);
    expect(v.dropped).toEqual([]);
    expect(v.verifiedRows).toHaveLength(1);
  });

  it("accepts an absolute path inside the cwd", () => {
    const abs = join(cwd, "src", "council", "debate.ts");
    const v = validateGroundingCitations(`- claim [REFUTED via ${abs}:10:3]`, cwd);
    expect(v.dropped).toEqual([]);
    expect(v.verifiedRows).toHaveLength(1);
  });

  it("tool-prefixed citation past the end is still dropped", () => {
    const v = validateGroundingCitations("- x [CONFIRMED via read_file:src/council/debate.ts:999]", cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped[0]).toMatchObject({ citation: "read_file:src/council/debate.ts:999" });
  });

  it("an ambiguous bare basename is dropped (two files named dup.ts)", () => {
    const v = validateGroundingCitations("- x [CONFIRMED via dup.ts:1]", cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped[0]!.reason).toContain("ambiguous");
  });

  it("an unknown bare basename is dropped", () => {
    const v = validateGroundingCitations("- x [CONFIRMED via nowhere.ts:1]", cwd);
    expect(v.dropped[0]!.reason).toContain("not found");
  });

  it("Dockerfile:2 keeps its line (not mistaken for a tool prefix)", () => {
    expect(normalizeCitationTarget("Dockerfile:2")).toBe("Dockerfile:2");
    expect(normalizeCitationTarget("read_file:`src/a.ts`:3 (lines)")).toBe("src/a.ts:3");
    expect(normalizeCitationTarget("C:\\repo\\a.ts:3")).toBe("C:\\repo\\a.ts:3");
  });

  // Fix round 2, N1 — a trailing parenthetical carrying the line spec is parsed,
  // never stripped: stripping it let a fabricated line pass on file existence.
  it.each([
    ["(line 999999)", "src/council/debate.ts (line 999999)"],
    ["(lines 90000-90010)", "src/council/debate.ts (lines 90000-90010)"],
    ["(L 99)", "src/council/debate.ts (L 99)"],
    ["(:31)", "src/council/debate.ts (:31)"],
    ["tool prefix + (line N)", "read_file:src/council/debate.ts (line 500)"],
  ])("drops an out-of-range parenthetical line spec %s", (_label, target) => {
    const v = validateGroundingCitations(`- claim [CONFIRMED via ${target}]`, cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped[0]!.reason).toContain("outside the file");
  });

  it.each([
    ["(lines 10-20)", "src/council/debate.ts (lines 10-20)"],
    ["(line 30)", "src/council/debate.ts (line 30)"],
    ["(L 12)", "src/council/debate.ts (L 12)"],
    ["(L 3-5)", "src/council/debate.ts (L 3-5)"],
    ["(:7)", "src/council/debate.ts (:7)"],
    ["(read_file) still stripped", "src/council/debate.ts:10 (read_file)"],
  ])("keeps an in-range parenthetical line spec %s", (_label, target) => {
    const v = validateGroundingCitations(`- claim [CONFIRMED via ${target}]`, cwd);
    expect(v.dropped).toEqual([]);
    expect(v.verifiedRows).toHaveLength(1);
  });

  it.each([
    "src/council/debate.ts:10-90000",
    "src/council/debate.ts (lines 10-90000)",
    "src/council/debate.ts line 5-31",
    "src/council/debate.ts#L5-L40",
  ])("drops a range whose END line is past the file: %s", (target) => {
    const v = validateGroundingCitations(`- claim [CONFIRMED via ${target}]`, cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped[0]!.reason).toContain("outside the file");
  });

  // A target that already carries a line spec must not get a SECOND spec appended:
  // `file:10 (line 999999)` used to become `file:10:999999` (read as a column, fail-open).
  it.each([
    "src/council/debate.ts:10 (line 999999)",
    "src/council/debate.ts:10 (lines 90000-90010)",
    "src/council/debate.ts#L10 (line 500)",
    "src/council/debate.ts:10-12 (lines 20-25)",
  ])("drops a citation whose two line specs disagree: %s", (target) => {
    const v = validateGroundingCitations(`- claim [CONFIRMED via ${target}]`, cwd);
    expect(v.verifiedRows).toEqual([]);
    expect(v.dropped).toHaveLength(1);
  });

  it.each([
    ["src/council/debate.ts:10 (line 10)", "src/council/debate.ts:10"],
    ["src/council/debate.ts:10-12 (lines 10-12)", "src/council/debate.ts:10-12"],
  ])("keeps a citation whose parenthetical repeats the same spec: %s", (target, normalized) => {
    expect(normalizeCitationTarget(target)).toBe(normalized);
    const v = validateGroundingCitations(`- claim [CONFIRMED via ${target}]`, cwd);
    expect(v.dropped).toEqual([]);
    expect(v.verifiedRows).toHaveLength(1);
  });

  it("strips one unmatched trailing ')' instead of dropping a real citation", () => {
    expect(normalizeCitationTarget("src/council/debate.ts:10)")).toBe("src/council/debate.ts:10");
    expect(normalizeCitationTarget("src/council/debate.ts:10 (read_file)")).toBe("src/council/debate.ts:10");
    const v = validateGroundingCitations("- claim [CONFIRMED via src/council/debate.ts:10)]", cwd);
    expect(v.dropped).toEqual([]);
    expect(v.verifiedRows).toHaveLength(1);
  });

  it("an unrecognised parenthetical with digits is not stripped (citation dropped)", () => {
    expect(normalizeCitationTarget("src/council/debate.ts (rev 2)")).toBe("src/council/debate.ts (rev 2)");
    const v = validateGroundingCitations("- claim [CONFIRMED via src/council/debate.ts (rev 2)]", cwd);
    expect(v.verifiedRows).toEqual([]);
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
