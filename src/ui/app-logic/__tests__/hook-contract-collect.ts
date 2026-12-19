/**
 * hook-contract-collect.ts — flattens the hook sequence of `useAppLogic`.
 *
 * One line per React/OpenTUI hook call, in call order: the hook name, the binding it initialises (if any) and,
 * for hooks that take one, the deps array text (comments stripped, whitespace collapsed). A call to a hook
 * defined in this repo (relative import or same module) is not recorded itself: the collector descends into
 * that hook's body instead, so moving a contiguous run of hooks into a custom hook leaves the sequence
 * byte-identical while any change of order, binding or deps array does not.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";

const DEPS_HOOKS = new Set([
  "useEffect",
  "useLayoutEffect",
  "useInsertionEffect",
  "useMemo",
  "useCallback",
  "useImperativeHandle",
]);
const HOOK_NAME = /^use[A-Z0-9]/;

type Parsed = { sf: ts.SourceFile; file: string };
const cache = new Map<string, Parsed>();

function load(file: string): Parsed {
  const hit = cache.get(file);
  if (hit) return hit;
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const parsed = { sf: ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, kind), file };
  cache.set(file, parsed);
  return parsed;
}

function resolveModule(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec).replace(/\.js$/, "");
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    if (existsSync(base + ext)) return base + ext;
  }
  return null;
}

/** Body of the function named `name` declared at the top level of `p` (function or const arrow). */
function findFunctionBody(p: Parsed, name: string): ts.Node | null {
  for (const st of p.sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === name && st.body) return st.body;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) {
          const init = d.initializer;
          if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) return init.body;
        }
      }
    }
  }
  return null;
}

/** Where a hook name used in `p` is defined, if in this repo. */
function resolveLocalHook(p: Parsed, name: string): { target: Parsed; body: ts.Node } | null {
  const own = findFunctionBody(p, name);
  if (own) return { target: p, body: own };
  for (const st of p.sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause?.namedBindings) continue;
    const nb = st.importClause.namedBindings;
    if (!ts.isNamedImports(nb)) continue;
    for (const el of nb.elements) {
      if (el.name.text !== name) continue;
      const file = resolveModule(p.file, (st.moduleSpecifier as ts.StringLiteral).text);
      if (!file) return null;
      const target = load(file);
      const body = findFunctionBody(target, el.propertyName?.text ?? name);
      return body ? { target, body } : null;
    }
  }
  return null;
}

function stripComments(text: string): string {
  const sc = ts.createScanner(ts.ScriptTarget.ES2022, false, ts.LanguageVariant.Standard, text);
  let out = "";
  for (let k = sc.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = sc.scan()) out += `${sc.getTokenText()} `;
  return out
    .replace(/\s+/g, " ")
    .replace(/ ?([.,()[\]?!]) ?/g, "$1")
    .trim();
}

function depsText(call: ts.CallExpression, sf: ts.SourceFile): string {
  const last = call.arguments[call.arguments.length - 1];
  if (call.arguments.length < 2 || !last || !ts.isArrayLiteralExpression(last)) return "none";
  return last.elements.map((e) => stripComments(e.getText(sf))).join(", ");
}

function bindingText(call: ts.CallExpression, sf: ts.SourceFile): string {
  let p: ts.Node = call.parent;
  while (p && (ts.isAsExpression(p) || ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p))) p = p.parent;
  if (p && ts.isVariableDeclaration(p)) return stripComments(p.name.getText(sf));
  return "";
}

function calleeName(call: ts.CallExpression): string | null {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name)) return e.name.text;
  return null;
}

function walk(p: Parsed, node: ts.Node, out: string[], stack: string[]): void {
  const visit = (n: ts.Node): void => {
    if (n !== node && ts.isFunctionLike(n)) return;
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name && HOOK_NAME.test(name)) {
        // Arguments first: a hook's argument cannot itself contain hook calls outside a function, but keep
        // evaluation order faithful anyway.
        for (const a of n.arguments) visit(a);
        const local = ts.isIdentifier(n.expression) ? resolveLocalHook(p, name) : null;
        if (local) {
          const key = `${local.target.file}#${name}`;
          if (stack.includes(key)) throw new Error(`recursive hook ${name}`);
          walk(local.target, local.body, out, [...stack, key]);
          return;
        }
        const binding = bindingText(n, p.sf);
        const deps = DEPS_HOOKS.has(name) ? ` deps=[${depsText(n, p.sf)}]` : "";
        out.push(`${name}${binding ? ` ${binding}` : ""}${deps}`);
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
}

/** Flattened hook sequence of the exported `fnName` in `file`. */
export function collectHookContract(file: string, fnName: string): string[] {
  const p = load(file);
  const body = findFunctionBody(p, fnName);
  if (!body) throw new Error(`${fnName} not found in ${file}`);
  const out: string[] = [];
  walk(p, body, out, [`${file}#${fnName}`]);
  return out;
}
