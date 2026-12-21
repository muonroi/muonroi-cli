import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup";
import {
  BASELINE_REL,
  compare,
  countLines,
  emptyBaseline,
  isProductionSource,
  LIMITS,
  measureFunctions as measure,
  parseComplexity,
  runCheck,
  scanSource,
} from "../check-size-ratchet.js";

function measureFunctions(file: string, text: string) {
  return measure(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
}
describe("check-size-ratchet — measurement", () => {
  it("uses the documented limits", () => {
    expect(LIMITS).toEqual({ files: 1000, functions: 300, imports: 18, complexity: 44 });
  });

  it("counts lines without the trailing newline", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
  });

  it("measures declarations, arrows, class methods, constructors, accessors and generators", () => {
    const src = [
      "function decl() {", // 1-3
      "  a();",
      "}",
      "const arrow = () => {", // 4-6
      "  a();",
      "};",
      "class K {", // method 7-9, ctor 10-12
      "  m() {",
      "    a();",
      "  }",
      "  constructor() {",
      "    a();",
      "  }",
      "  get g() {", // 13-15
      "    return 1;",
      "  }",
      "}",
      "function* gen() {", // 18-20
      "  yield 1;",
      "}",
      "",
    ].join("\n");
    const got = Object.fromEntries(measureFunctions("src/a.ts", src).map((m) => [m.key, m.lines]));
    expect(got).toEqual({
      "src/a.ts::decl": 3,
      "src/a.ts::arrow": 3,
      "src/a.ts::K.m": 3,
      "src/a.ts::K.constructor": 3,
      "src/a.ts::K.g": 3,
      "src/a.ts::gen": 3,
    });
  });

  it("measures nested functions separately and qualifies them by their parents", () => {
    const src = "function outer() {\n  const inner = () => {\n    a();\n    b();\n  };\n  inner();\n}\n";
    const got = Object.fromEntries(measureFunctions("src/a.ts", src).map((m) => [m.key, m.lines]));
    expect(got).toEqual({ "src/a.ts::outer": 7, "src/a.ts::outer.inner": 4 });
  });

  it("names callbacks by their callee and numbers repeats stably", () => {
    const src = "run(() => {\n  a();\n});\nrun(() => {\n  b();\n});\n";
    const keys = measureFunctions("src/a.tsx", src).map((m) => m.key);
    expect(keys).toEqual(["src/a.tsx::<run>", "src/a.tsx::<run>#2"]);
  });

  it("keeps keys single-line for IIFEs and computed callees", () => {
    const src = "(() => {\n  a();\n})();\nget(1)(() => {\n  b();\n});\n";
    expect(measureFunctions("src/a.ts", src).map((m) => m.key)).toEqual(["src/a.ts::<iife>", "src/a.ts::<call>"]);
  });

  it("scans production src only", () => {
    expect(isProductionSource("src/orchestrator/orchestrator.ts")).toBe(true);
    expect(isProductionSource("src/ui/app.tsx")).toBe(true);
    expect(isProductionSource("src/a.test.ts")).toBe(false);
    expect(isProductionSource("src/a.spec.tsx")).toBe(false);
    expect(isProductionSource("src/x/__tests__/a.ts")).toBe(false);
    expect(isProductionSource("src/__test-stubs__/cleanup.ts")).toBe(false);
    expect(isProductionSource("src/types.d.ts")).toBe(false);
    expect(isProductionSource("scripts/a.ts")).toBe(false);
  });
});

const file = "src/legacy.ts";
const imports = (n: number) => Array.from({ length: n }, (_, i) => `import 'dep-${i}';`).join("\n");
const body = (lines: number) => `function large() {\n${"  run();\n".repeat(lines - 2)}}\n`;
describe("per-metric exceptions", () => {
  it("accepts exact limits and rejects each new overage", () => {
    const clean = scanSource(file, `${body(300) + imports(18)}\n${"\n".repeat(682)}`);
    expect(clean).toEqual(emptyBaseline());
    const over = scanSource(file, `${body(301) + imports(19)}\n${"\n".repeat(681)}`);
    expect(over.files[file]).toBe(1001);
    expect(over.functions[`${file}::large`]).toBe(301);
    expect(over.imports[file]).toBe(19);
    expect(compare(over, emptyBaseline())).toHaveLength(3);
  });
  it("permits a legacy item to hold, shrink, or disappear, never to grow", () => {
    const before = scanSource(file, body(350) + "\n".repeat(700));
    expect(compare(before, before)).toEqual([]);
    expect(compare(scanSource(file, body(340)), before)).toEqual([]);
    expect(compare(emptyBaseline(), before)).toEqual([]);
    expect(compare(scanSource(file, body(351) + "\n".repeat(700)), before)).toHaveLength(2);
  });
  it("still rejects a new oversized method inside a shrinking legacy file", () => {
    const before = scanSource(file, body(350) + "\n".repeat(700));
    const after = scanSource(file, `class NewOwner {\n${body(301).replace("function ", "")}}\n`);
    expect(compare(after, before)).toEqual(["functions src/legacy.ts::NewOwner.large: 301 > limit 300"]);
  });
  it("counts distinct static value imports, excluding inline and whole type-only clauses", () => {
    const code =
      imports(18) +
      "\n" +
      [
        "import {again} from 'dep-1';",
        "import type {T} from 'only';",
        "import {type U,type V} from 'also-types';",
      ].join("\n");
    expect(scanSource(file, code).imports).toEqual({});
    expect(scanSource(file, `${code}\nimport {type X,y} from 'mixed';`).imports[file]).toBe(19);
  });
  it("maps Biome's Windows positions to the innermost callback and preserves its identity across line shifts", () => {
    const code = "function outer() { const first = () => 1; const second = () => 2; }";
    const report = (score: number, line: number) =>
      "::notice title=lint/complexity/noExcessiveCognitiveComplexity,file=src\\legacy.ts,line=" +
      line +
      ",endLine=" +
      line +
      ",col=" +
      (code.lastIndexOf("=>") + 1) +
      ",endColumn=65::Excessive complexity of " +
      score +
      " detected (max: 15).";
    expect(parseComplexity(report(44, 1)).size).toBe(0);
    const pins = scanSource(file, code, parseComplexity(report(45, 1)).get(file));
    expect(pins.complexity).toEqual({ "src/legacy.ts::outer.second": 45 });
    const changed = scanSource(file, `\n${code}`, parseComplexity(report(46, 2)).get(file));
    expect(compare(changed, pins)).toEqual(["complexity src/legacy.ts::outer.second: 46 > baseline 45"]);
    expect(() => parseComplexity("invalid report")).toThrow(/Unexpected Biome/);
  });
});

describe("production scan and baseline updates", () => {
  const roots: string[] = [];
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "size-check-"));
    roots.push(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, file), "export const small = 1;");
    return root;
  }
  afterEach(() => {
    for (const root of roots.splice(0)) bestEffortRemoveSync(root, "size-check");
  });
  it("refuses to bootstrap, inflate or hide a new allowance", () => {
    const root = fixture();
    const path = join(root, BASELINE_REL);
    expect(runCheck(root, ["--update-baseline"]).exitCode).toBe(1);
    const pin = emptyBaseline();
    pin.functions[`${file}::large`] = 320;
    writeFileSync(path, JSON.stringify(pin));
    writeFileSync(join(root, file), body(321));
    expect(runCheck(root, ["--update-baseline", "--force"]).exitCode).toBe(1);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(pin);
    writeFileSync(join(root, file), body(310));
    expect(runCheck(root, ["--update-baseline"]).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).functions).toEqual({ "src/legacy.ts::large": 310 });
    writeFileSync(join(root, file), body(299));
    expect(runCheck(root, ["--update-baseline"]).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(emptyBaseline());
  }, 30000);
  it("fails closed on malformed pins and detects complexity via the installed Biome", () => {
    const root = fixture();
    writeFileSync(join(root, BASELINE_REL), "{}");
    expect(() => runCheck(root, [])).toThrow(/Invalid baseline/);
    writeFileSync(join(root, BASELINE_REL), JSON.stringify(emptyBaseline()));
    writeFileSync(
      join(root, file),
      "export function hard(x:number){\n" +
        Array.from({ length: 46 }, (_, i) => `if(x===${i}) return x;`).join("\n") +
        "\nreturn 0;}",
    );
    const result = runCheck(root, []);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("complexity src/legacy.ts::hard");
  }, 30000);
  it("rejects manual increases and stale exceptions against the PR target", () => {
    const root = fixture();
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "--quiet");
    const path = join(root, BASELINE_REL);
    const pin = emptyBaseline();
    pin.functions[`${file}::large`] = 310;
    writeFileSync(path, JSON.stringify(pin));
    git("add", BASELINE_REL);
    const commit = () =>
      git(
        "-c",
        "user.name=guard",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "baseline fixture",
      );
    commit();
    commit();
    writeFileSync(join(root, file), body(310));
    expect(runCheck(root, ["--check-parent"]).exitCode).toBe(0);
    writeFileSync(join(root, file), body(305));
    expect(runCheck(root, ["--check-parent"]).exitCode).toBe(1);
    pin.functions[`${file}::large`] = 315;
    writeFileSync(path, JSON.stringify(pin));
    writeFileSync(join(root, file), body(315));
    expect(runCheck(root, ["--check-parent"]).output).toContain("raised allowance");
  }, 30000);
});
