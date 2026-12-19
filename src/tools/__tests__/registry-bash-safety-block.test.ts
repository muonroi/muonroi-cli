/**
 * A catastrophic bash command refused by `BashTool.prepareCommand` must reach
 * the tool-engine safety intercept as a FAILURE it recognises — the exact chain
 * registry bash.execute → toToolResult → parseSafetyBlock that tool-engine runs
 * on every bash tool-result.
 *
 * Bug: registry's toolResultText prefixed the refusal with "ERROR: " and
 * returned a plain string, so toToolResult reported `success: true` and the
 * anchored parseSafetyBlock never matched — safe mode showed no approval card
 * and the model was told the call succeeded.
 *
 * The probe command only ECHOES a word that matches the `\bmkfs\b` catastrophic
 * pattern, so even a regressed guard could not run anything destructive.
 */

import os from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSafetyBlock } from "../../orchestrator/safety-intercept.js";
import { toToolResult } from "../../orchestrator/tool-utils.js";
import { checkCatastrophicCommand } from "../../utils/permission-mode.js";
import { BashTool } from "../bash.js";
import { createBuiltinTools } from "../registry.js";

const PROBE = "echo mkfs-guard-probe";

interface ToolWithExecute {
  execute?: (input: unknown, extra?: unknown) => Promise<unknown> | unknown;
}

async function runBashTool(args: Record<string, unknown>): Promise<unknown> {
  const tools = createBuiltinTools(new BashTool(os.tmpdir()), "agent");
  const t = tools.bash as ToolWithExecute;
  if (!t?.execute) throw new Error("bash tool has no execute");
  return t.execute(args, { toolCallId: "safety-block-probe" });
}

/** Mirrors tool-engine's intercept input: output and error joined. */
function joinedText(tr: { output?: unknown; error?: unknown }): string {
  return [tr.output, tr.error].filter((x): x is string => typeof x === "string").join("\n");
}

describe("bash tool — catastrophic block reaches the safety intercept", () => {
  let savedEscape: string | undefined;
  beforeEach(() => {
    savedEscape = process.env.MUONROI_ALLOW_CATASTROPHIC;
    delete process.env.MUONROI_ALLOW_CATASTROPHIC;
  });
  afterEach(() => {
    if (savedEscape === undefined) delete process.env.MUONROI_ALLOW_CATASTROPHIC;
    else process.env.MUONROI_ALLOW_CATASTROPHIC = savedEscape;
  });

  it("precondition: the probe matches a catastrophic pattern", () => {
    expect(checkCatastrophicCommand(PROBE)?.kind).toBe("catastrophic");
  });

  it.each([
    ["foreground", {}],
    ["background", { background: true }],
  ])("%s: the block is a failure that parseSafetyBlock recognises", async (_label, extra) => {
    const raw = await runBashTool({ command: PROBE, timeout: 10_000, ...extra });
    const tr = toToolResult(raw, "bash");

    expect(tr.success).toBe(false);
    const parsed = parseSafetyBlock(joinedText(tr));
    expect(parsed?.kind).toBe("catastrophic");
    expect(parsed?.reason).toMatch(/mkfs formats a filesystem/);
    // Nothing ran: the echo's output never appears.
    expect(joinedText(tr)).not.toMatch(/^mkfs-guard-probe$/m);
  });
});
