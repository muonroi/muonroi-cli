/**
 * boundary.test.ts — app-logic modules are leaves of use-app-logic.tsx, never the other way round.
 *
 * They must not import use-app-logic.tsx (a cycle back into the hook they were split from) nor src/index.ts
 * (it runs code on load, e.g. setRenderSink), so each module stays importable — and unit-testable — alone.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FORBIDDEN = [resolve(ROOT, "../use-app-logic"), resolve(ROOT, "../../index")];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "__tests__") out.push(...sources(p));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;

describe("app-logic module boundary", () => {
  it("no app-logic module imports use-app-logic.tsx or src/index.ts", () => {
    const offenders: string[] = [];
    for (const file of sources(ROOT)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(IMPORT_RE)) {
        const spec = m[1];
        if (!spec.startsWith(".")) continue;
        const target = resolve(dirname(file), spec).replace(/\.(js|ts|tsx)$/, "");
        if (FORBIDDEN.includes(target)) offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("detects a forbidden import (self-check of the matcher)", () => {
    const spec = "../use-app-logic.js";
    const target = resolve(ROOT, spec).replace(/\.(js|ts|tsx)$/, "");
    expect(FORBIDDEN).toContain(target);
  });
});
