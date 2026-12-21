/** Production code size, runtime import fan-out and per-function cognitive complexity. */
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const BASELINE_REL = "scripts/.size-ratchet-baseline.json";
export const LIMITS = { files: 1000, functions: 300, imports: 18, complexity: 44 } as const;
type Metric = keyof typeof LIMITS;
const metrics = Object.keys(LIMITS) as Metric[];
export type Baseline = Record<Metric, Record<string, number>>;
export function emptyBaseline(): Baseline {
  return { files: {}, functions: {}, imports: {}, complexity: {} };
}
interface Measure {
  key: string;
  lines: number;
  line: number;
  start: number;
  end: number;
}
const TEST_DIRS = new Set(["__tests__", "__test-stubs__", "__test-helpers__", "__mocks__"]);

export function isProductionSource(rel: string): boolean {
  if (
    rel.split("/").includes("node_modules") ||
    !rel.startsWith("src/") ||
    !/\.tsx?$/.test(rel) ||
    rel.endsWith(".d.ts")
  )
    return false;
  if (/\.(test|spec)\.tsx?$/.test(rel)) return false;
  return !rel.split("/").some((seg) => TEST_DIRS.has(seg));
}

export function countLines(src: string): number {
  if (src.length === 0) return 0;
  const n = src.split("\n").length;
  return src.endsWith("\n") ? n - 1 : n;
}

function nameOfProperty(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return `[${name.getText()}]`;
}

function bindingName(name: ts.BindingName): string {
  return ts.isIdentifier(name) ? name.text : name.getText();
}

/** A function-like node's own name; arrows/anonymous expressions borrow from their binding site. */
function functionName(node: ts.Node): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isFunctionDeclaration(node)) return node.name?.text ?? "default";
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return nameOfProperty(node.name) ?? "<method>";
  }
  if (ts.isFunctionExpression(node) && node.name) return node.name.text;
  let outer: ts.Node = node;
  while (outer.parent && ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
  const parent = outer.parent;
  if (parent) {
    if (ts.isVariableDeclaration(parent)) return bindingName(parent.name);
    if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
      return nameOfProperty(parent.name) ?? "<anonymous>";
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return parent.left.getText();
    }
    if (ts.isExportAssignment(parent)) return "default";
    // Callbacks are named by what they are passed to, so adding an unrelated callback does not renumber them.
    if (ts.isCallExpression(parent)) {
      if (parent.expression === outer) return "<iife>";
      const callee = parent.expression.getText();
      return /^[\w$.?!]+$/.test(callee) ? `<${callee}>` : "<call>";
    }
    if (ts.isJsxExpression(parent) && parent.parent && ts.isJsxAttribute(parent.parent)) {
      return `<${parent.parent.name.getText()}>`;
    }
  }
  return "<anonymous>";
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** Every function in the file with its line span (start of node, comments excluded, to its closing line). */
export function measureFunctions(rel: string, sf: ts.SourceFile): Measure[] {
  const out: Measure[] = [];
  const seen = new Map<string, number>();

  const visit = (node: ts.Node, scope: readonly string[]): void => {
    let next = scope;
    if (isFunctionLike(node)) {
      const name = functionName(node);
      const base = [...scope, name].join(".");
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      const qualified = n === 1 ? base : `${base}#${n}`;
      const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
      const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
      out.push({
        key: `${rel}::${qualified}`,
        start: node.getStart(sf),
        end: node.end,
        lines: end - start + 1,
        line: start + 1,
      });
      next = [...scope, n === 1 ? name : `${name}#${n}`];
    } else if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      next = [...scope, node.name.text];
    }
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(sf, []);
  return out;
}

interface Finding {
  line: number;
  column: number;
  score: number;
}

// Biome 2.4.13's JSON reporter emits unescaped Windows paths. The GitHub
// reporter includes columns, needed to distinguish callbacks on the same line.
export function parseComplexity(output: string): Map<string, Finding[]> {
  const files = new Map<string, Finding[]>();
  for (const row of output.split(/\r?\n/)) {
    if (!row.trim()) continue;
    const hit =
      /^::\w+ title=lint\/complexity\/noExcessiveCognitiveComplexity,file=(.+),line=(\d+),endLine=\d+,col=(\d+),endColumn=\d+::Excessive complexity of (\d+) detected/.exec(
        row,
      );
    if (!hit) throw new Error(`Unexpected Biome diagnostic: ${row.slice(0, 200)}`);
    const [, path, line, column, score] = hit;
    const file = path.replaceAll("\\", "/");
    if (!isProductionSource(file) || Number(score) <= LIMITS.complexity) continue;
    const list = files.get(file) ?? [];
    list.push({ line: Number(line), column: Number(column), score: Number(score) });
    files.set(file, list);
  }
  return files;
}

function importCount(sf: ts.SourceFile): number {
  const modules = new Set<string>();
  for (const node of sf.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const clause = node.importClause;
    if (clause?.isTypeOnly) continue;
    const bindings = clause?.namedBindings;
    if (
      !clause?.name &&
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((e) => e.isTypeOnly)
    )
      continue;
    modules.add(node.moduleSpecifier.text);
  }
  return modules.size;
}

export function scanSource(file: string, src: string, findings: Finding[] = [], result = emptyBaseline()): Baseline {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const lines = countLines(src),
    imports = importCount(sf);
  if (lines > LIMITS.files) result.files[file] = lines;
  if (imports > LIMITS.imports) result.imports[file] = imports;
  const functions = measureFunctions(file, sf);
  for (const fn of functions) if (fn.lines > LIMITS.functions) result.functions[fn.key] = fn.lines;
  // Preorder puts the innermost containing function last.
  for (const { line, column, score } of findings) {
    const pos = sf.getPositionOfLineAndCharacter(line - 1, column - 1);
    const owner = functions.filter((fn) => fn.start <= pos && pos < fn.end).at(-1);
    if (!owner || result.complexity[owner.key] !== undefined)
      throw new Error(`Unmapped Biome finding at ${file}:${line}:${column}`);
    result.complexity[owner.key] = score;
  }
  return result;
}

export function scanRepo(root: string): Baseline {
  const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
  const report = execFileSync(
    "node",
    [
      biome,
      "lint",
      "--only=complexity/noExcessiveCognitiveComplexity",
      "--max-diagnostics=none",
      "--reporter=github",
      "src",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const findings = parseComplexity(report);
  const result = emptyBaseline();

  const dir = join(root, "src");
  for (const path of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
    const file = `src/${path.replaceAll("\\", "/")}`;
    if (!isProductionSource(file)) continue;
    const bytes = readFileSync(join(dir, path));
    if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 in ${file}`);
    scanSource(file, bytes.toString("utf8"), findings.get(file), result);
    findings.delete(file);
  }
  if (findings.size) throw new Error(`Unexpected Biome paths: ${[...findings.keys()].join(", ")}`);
  return result;
}

export function compare(now: Baseline, allowed: Baseline): string[] {
  const errors: string[] = [];
  for (const metric of metrics) {
    for (const [key, value] of Object.entries(now[metric])) {
      const pin = allowed[metric][key];
      const limit = pin ?? LIMITS[metric];
      if (value > limit)
        errors.push(`${metric} ${key}: ${value} > ${pin === undefined ? "limit " : "baseline "}${limit}`);
    }
  }
  return errors;
}

function parseBaseline(raw: string): Baseline {
  const parsed = JSON.parse(raw) as Baseline;
  for (const metric of metrics) {
    const group = parsed?.[metric];
    if (!group || typeof group !== "object" || Array.isArray(group))
      throw new Error(`Invalid baseline section: ${metric}`);
    for (const [key, value] of Object.entries(group)) {
      if (!Number.isSafeInteger(value) || value <= LIMITS[metric])
        throw new Error(`Invalid baseline value: ${metric} ${key}`);
    }
  }
  return parsed;
}

export function runCheck(root: string, args: readonly string[]): { exitCode: number; output: string } {
  const path = join(root, BASELINE_REL);
  if (!existsSync(path)) return { exitCode: 1, output: `Missing baseline: ${BASELINE_REL}` };
  const pins = parseBaseline(readFileSync(path, "utf8"));
  const now = scanRepo(root);
  const errors = compare(now, pins);
  const checkParent = args.includes("--check-parent");
  if (checkParent) {
    // The PR merge commit's first parent is the target branch. On initial
    // rollout that parent has no baseline. Missing Git history is an error.
    const git = (...cmd: string[]) => execFileSync("git", cmd, { cwd: root, encoding: "utf8" });
    if (git("ls-tree", "HEAD^1", "--", BASELINE_REL).trim()) {
      const parent = parseBaseline(git("show", `HEAD^1:${BASELINE_REL}`));
      errors.push(...compare(pins, parent).map((msg) => `raised allowance: ${msg}`));
    }
  }
  const summary = metrics.map((k) => `${k} above ${LIMITS[k]}: ${Object.keys(now[k]).length}`).join(", ");
  if (errors.length)
    return {
      exitCode: 1,
      output: [summary, ...errors, "Split the new responsibility or reduce the offending metric."].join("\n"),
    };
  const shrank = compare(pins, now);
  if (args.includes("--update-baseline")) {
    writeFileSync(path, serialize(now));
    return { exitCode: 0, output: `${summary}\nBaseline tightened.` };
  }
  const hint = shrank.length
    ? "\n" +
      shrank.length +
      " reduced or removed. Run bun run lint:size --update-baseline and commit the smaller baseline."
    : "";
  return { exitCode: checkParent && shrank.length ? 1 : 0, output: summary + hint };
}

export function serialize(data: Baseline): string {
  const ordered = emptyBaseline();
  for (const k of metrics) for (const key of Object.keys(data[k]).sort()) ordered[k][key] = data[k][key];
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

if (import.meta.main) {
  const result = runCheck(resolve(fileURLToPath(new URL(".", import.meta.url)), ".."), process.argv.slice(2));
  console.log(`[lint:size] ${result.output}`);
  process.exitCode = result.exitCode;
}
