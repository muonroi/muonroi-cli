/**
 * Every production entry point must load the catalog through `discoverThenLoadCatalog()`: a bare
 * `loadCatalog()` builds no rows for `models: "discover"` providers (Task 5 review). This guard
 * fails when a new entry point calls `loadCatalog()` directly.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
/** The helper itself, the registry that defines loadCatalog, and the custom-provider refresh after add/remove. */
const ALLOWED = new Set(["models/registry.ts", "providers/custom/discover.ts", "providers/custom/manage.ts"]);

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "__test-helpers__" || entry.name === "__test-stubs__") continue;
      out.push(...productionFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("catalog entry points", () => {
  it("no production file outside the helper calls loadCatalog() directly", () => {
    const offenders = productionFiles(SRC)
      .map((f) => relative(SRC, f).split(sep).join("/"))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => /\bloadCatalog\(\)/.test(stripComments(readFileSync(join(SRC, rel), "utf8"))));
    expect(offenders).toEqual([]);
  });
});
