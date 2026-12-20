import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

// These are data protocols with their own consumers. They are not diagnostic sinks.
const dataAppends = new Set([
  "ee/artifact-cache.ts", // tool output cache
  "ee/search.ts", // Experience Engine stop-extractor input
  "ee/session-trajectory.ts", // replay corpus
  "orchestrator/pending-calls.ts", // recovery journal
  "tools/bash.ts", // user-requested process output
  "usage/product-ledger.ts", // product budget accounting
  "utils/settings-store.ts", // gitignore
  "workflow/plan-review-convergence.ts", // plan artifact
]);

it("keeps CLI log appends in the application writer", () => {
  const bypasses: string[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.(test|spec)\./.test(entry.name)) continue;
    const full = join(entry.parentPath, entry.name);
    const file = relative(root, full).split(sep).join("/");
    if (file.startsWith("__") || file.includes("/__") || dataAppends.has(file) || file === "utils/logger.ts") continue;
    const source = readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    if (/\b(?:appendFile(?:Sync)?|createWriteStream)\s*\(/.test(source)) bypasses.push(file);
  }
  expect(bypasses).toEqual([]);
});
