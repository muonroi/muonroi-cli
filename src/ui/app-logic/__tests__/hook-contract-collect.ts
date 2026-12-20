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

/** Hooks that call their function argument during render (a memo factory or a lazy state initialiser). */
const RENDER_TIME_CALLBACK_HOOKS = new Set(["useMemo", "useState", "useReducer", "useLiveState", "useRef"]);

function runsDuringRender(fn: ts.Node): boolean {
  const call = fn.parent;
  if (!call || !ts.isCallExpression(call) || !call.arguments.includes(fn as ts.Expression)) return false;
  const name = calleeName(call);
  return name !== null && RENDER_TIME_CALLBACK_HOOKS.has(name);
}

/**
 * Forward references ("TDZ report") of the top-level statements of `fnName`: every read of a binding that a
 * LATER top-level statement of the same body declares. A read inside a nested function (a callback or effect
 * body) is `deferred` — it runs after the binding is initialised, so it is safe today, but it pins the order:
 * moving the reader into a custom hook called before the declaration would pass the binding as an argument
 * and throw. A read outside any nested function, or inside a memo factory / lazy state initialiser (they run
 * during render), is `immediate` — a TDZ ReferenceError on every render.
 * Name-based (no checker): a read whose name a nested scope of the same statement redeclares is skipped.
 */
export function collectForwardRefs(file: string, fnName: string): string[] {
  const p = load(file);
  const body = findFunctionBody(p, fnName);
  if (!body || !ts.isBlock(body)) throw new Error(`${fnName} not found in ${file}`);
  const line = (n: ts.Node) => p.sf.getLineAndCharacterOfPosition(n.getStart(p.sf)).line + 1;
  const names = (b: ts.BindingName, out: string[]) => {
    if (ts.isIdentifier(b)) out.push(b.text);
    else for (const el of b.elements) if (!ts.isOmittedExpression(el)) names(el.name, out);
  };
  const stmts = body.statements;
  const declaredAt = new Map<string, number>();
  stmts.forEach((st, i) => {
    const own: string[] = [];
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) names(d.name, own);
    else if (ts.isFunctionDeclaration(st) && st.name) own.push(st.name.text);
    for (const n of own) if (!declaredAt.has(n)) declaredAt.set(n, i);
  });
  const out: string[] = [];
  stmts.forEach((st, i) => {
    const local = new Set<string>();
    const collectLocal = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) {
        const own: string[] = [];
        if (!ts.isBindingElement(n) || ts.isIdentifier(n.name)) names(n.name, own);
        for (const x of own) local.add(x);
      }
      ts.forEachChild(n, collectLocal);
    };
    ts.forEachChild(st, (c) => {
      // The statement's own top-level declarations are not shadows; only nested scopes are.
      if (ts.isVariableDeclarationList(c)) for (const d of c.declarations) ts.forEachChild(d, collectLocal);
      else collectLocal(c);
    });
    const seen = new Set<string>();
    const visit = (n: ts.Node, deferred: boolean): void => {
      const nested = deferred || (n !== st && ts.isFunctionLike(n) && !runsDuringRender(n));
      if (ts.isIdentifier(n)) {
        const parent = n.parent;
        const isName =
          (ts.isPropertyAccessExpression(parent) && parent.name === n) ||
          (ts.isPropertyAssignment(parent) && parent.name === n) ||
          (ts.isBindingElement(parent) && parent.propertyName === n) ||
          ts.isJsxAttribute(parent) ||
          (ts.isQualifiedName(parent) && parent.right === n);
        const at = declaredAt.get(n.text);
        if (!isName && at !== undefined && at > i && !local.has(n.text)) {
          const key = `${n.text}:${nested}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push(`L${line(st)} -> ${n.text} (declared L${line(stmts[at]!)}) ${nested ? "deferred" : "immediate"}`);
          }
        }
      }
      ts.forEachChild(n, (c) => visit(c, nested));
    };
    visit(st, false);
  });
  return out;
}
