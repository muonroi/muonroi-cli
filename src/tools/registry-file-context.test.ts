import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BashTool } from "./bash.js";
import { createBuiltinTools } from "./registry.js";

describe("native file context controls", () => {
  it("returns an outline for large unranged worker reads and preserves targeted excerpts", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "worker-file-outline-"));
    const bash = new BashTool(cwd);
    const lines = Array.from({ length: 2_500 }, (_, index) => `  ordinary line ${index + 1}`);
    lines[1_999] = "export function locateMe() {}";
    writeFileSync(join(cwd, "large.ts"), lines.join("\n"));
    try {
      const worker = createBuiltinTools(bash, "agent", { executionRole: "worker" });
      const outline = String(await worker.read_file.execute!({ file_paths: ["large.ts"] }, {} as never));
      expect(outline).toContain("2500 lines. Outline only.");
      expect(outline).toContain("2000 | export function locateMe()");
      expect(outline).not.toContain("ordinary line");
      const edit = await worker.edit_file.execute!(
        { file_path: "large.ts", old_string: "ordinary line 2001", new_string: "replacement" },
        {} as never,
      );
      expect(edit).toMatchObject({ success: false, output: expect.stringContaining("File must be read first") });
      const excerpt = String(
        await worker.read_file.execute!(
          { file_paths: [{ file_path: "large.ts", start_line: 2000, end_line: 2001 }] },
          {} as never,
        ),
      );
      expect(excerpt).toContain("2001 |   ordinary line 2001");

      const main = createBuiltinTools(bash, "agent", { executionRole: "orchestrator" });
      const mainRead = String(await main.read_file.execute!({ file_path: "large.ts" }, {} as never));
      expect(mainRead).toContain("ordinary line 1");
      expect(mainRead).not.toContain("Outline only");
    } finally {
      await bash.cleanup();
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("bounds a single excerpt, continues at the named line, previews, and rejects a stale application", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "native-file-context-"));
    const bash = new BashTool(cwd);
    const file = join(cwd, "fixture.txt");
    const before = Array.from({ length: 1000 }, (_, i) => `row ${i + 1}: ${"x".repeat(80)}`).join("\n");
    writeFileSync(file, before);
    try {
      const tools = createBuiltinTools(bash, "agent");
      const excerpt = String(
        await tools.read_file.execute!({ file_path: "fixture.txt", max_chars: 2048 }, {} as never),
      );
      expect(excerpt.length).toBeLessThanOrEqual(2048);
      expect(excerpt).toContain("Unreturned lines");
      expect(excerpt).not.toContain("full output in transcript");
      const next = Number(excerpt.match(/Unreturned lines (\d+)-/)![1]);
      const continuation = String(
        await tools.read_file.execute!({ file_path: "fixture.txt", start_line: next, end_line: next }, {} as never),
      );
      expect(continuation).toContain(`row ${next}:`);
      const preview = (await tools.edit_file.execute!(
        { file_path: "fixture.txt", old_string: "row 1:", new_string: "updated:", dry_run: true },
        {} as never,
      )) as any;
      expect(preview).toMatchObject({ success: true, preview: true });
      expect(preview.diff.patch).toContain("+updated:");
      expect(readFileSync(file, "utf8")).toBe(before);
      writeFileSync(file, "external update");
      const stale = (await tools.edit_file.execute!(
        { file_path: "fixture.txt", old_string: "external", new_string: "changed" },
        {} as never,
      )) as any;
      expect(stale.success).toBe(false);
      expect(stale.output).toContain("changed on disk");
      const tiny = String(await tools.read_file.execute!({ file_path: "fixture.txt", max_chars: 256 }, {} as never));
      expect(tiny).not.toContain("external update");
    } finally {
      await bash.cleanup();
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
