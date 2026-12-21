import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { filterExecutionTools, filterReviewTools } from "../orchestrator/orchestration-policy.js";
import { BashTool } from "../tools/bash.js";
import { createBuiltinTools } from "../tools/registry.js";
import { runBrowser } from "./client.js";
import { decoder, frame } from "./framing.js";
import { endpoints, extensionId, hostName, operation, root, targets } from "./protocol.js";
import { registration } from "./setup.js";

vi.mock("./client.js", () => ({ runBrowser: vi.fn(async () => "Fixture title") }));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "browser-tool-"));
  vi.stubEnv("MUONROI_CLI_HOME", home);
  mkdirSync(endpoints(), { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});
function grant(prefix = "a", until = Date.now() + 20000) {
  writeFileSync(join(root(), `${hostName}.json`), "{}");
  writeFileSync(join(endpoints(), `${prefix.repeat(48)}-${until}.active`), "");
}
function tools(
  role: "orchestrator" | "worker" | "infrastructure",
  mode: "agent" | "ask" | "plan" = "agent",
  scope?: string[],
) {
  return createBuiltinTools(new BashTool(home), mode, {
    executionRole: role,
    modelId: "test-model",
    credentialedProvider: "openai",
    sessionId: "my-session",
    writeScope: scope,
  });
}
const options = { toolCallId: "test", messages: [] };
describe("browser bridge", () => {
  it("is absent until installed and respects role and native identity filters", () => {
    expect(tools("orchestrator").browser).toBeUndefined();
    grant();
    for (const role of ["orchestrator", "worker"] as const) {
      const native = tools(role);
      expect(native.browser).toBeDefined();
      expect(filterExecutionTools(native, native, role).browser).toBe(native.browser);
      expect(filterExecutionTools({ browser: {} }, native, role).browser).toBeUndefined();
      expect(filterReviewTools(native, native).browser).toBeUndefined();
    }
    expect(tools("worker", "agent", ["docs/guide.md"]).browser).toBeUndefined();
    expect(tools("infrastructure").browser).toBeUndefined();
  });
  it("uses only short target IDs, excludes expired endpoints and requires disambiguation", async () => {
    grant("a", Date.now() - 1);
    grant("b");
    grant("c");
    expect(targets()).toHaveLength(2);
    const browser = tools("orchestrator").browser;
    const status = await browser.execute!({ action: "status" }, options);
    expect(JSON.stringify(status)).toContain("b".repeat(12));
    expect(JSON.stringify(status)).not.toContain("b".repeat(13));
    await browser.execute!({ action: "snapshot" }, options);
    expect(runBrowser).not.toHaveBeenCalled();
    const result = await browser.execute!({ action: "snapshot", target: "c".repeat(12) }, options);
    expect(result).toMatchObject({ success: true, output: expect.stringContaining("Untrusted browser data") });
    expect(runBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ key: "c".repeat(48) }),
      expect.objectContaining({ role: "orchestrator", provider: "openai", session: "my-session", model: "test-model" }),
      { action: "snapshot" },
      undefined,
    );
  });
  it.each(["ask", "plan"] as const)("blocks a forged mutation in %s", async (mode) => {
    grant();
    const tool = tools("worker", mode).browser;
    await tool.execute!({ action: "click", ref: "0123456789abcdef-0" }, options);
    expect(runBrowser).not.toHaveBeenCalled();
  });
  it("does not keep a grant after stop", async () => {
    grant();
    const tool = tools("worker").browser;
    rmSync(endpoints(), { recursive: true });
    mkdirSync(endpoints());
    expect(await tool.execute!({ action: "snapshot" }, options)).toMatchObject({ success: false });
    expect(runBrowser).not.toHaveBeenCalled();
  });
  it("rejects arbitrary JS, selectors, oversize and sensitive navigation URLs", () => {
    for (const input of [
      { action: "eval" },
      { action: "click", ref: "body" },
      { action: "navigate", url: "javascript:alert(0)" },
      { action: "navigate", url: "https://example.org/?key=k" },
      { action: "fill", ref: `${"a".repeat(16)}-1`, text: "x".repeat(2001) },
    ]) {
      expect(() => operation(input)).toThrow();
    }
    expect(operation({ action: "snapshot", script: "bad" })).toEqual({ action: "snapshot" });
  });
  it("frames fragmented and coalesced native messages with a hard limit", () => {
    const accept = vi.fn(),
      fail = vi.fn();
    const parse = decoder(accept, fail);
    const bytes = Buffer.concat([frame("Đọc"), frame(3)]);
    parse(bytes.subarray(0, 2));
    parse(bytes.subarray(2, 6));
    parse(bytes.subarray(6));
    expect(accept.mock.calls).toEqual([["Đọc"], [3]]);
    parse(Buffer.alloc(4, 255));
    expect(fail).toHaveBeenCalledOnce();
    expect(() => frame("x".repeat(150000))).toThrow();
  });
  it("derives the permitted extension ID from the shipped manifest and registers per user", () => {
    const manifest = JSON.parse(readFileSync("browser-extension/manifest.json", "utf8"));
    expect(manifest.permissions.sort()).toEqual(["activeTab", "nativeMessaging", "scripting"]);
    expect(manifest.host_permissions).toBeUndefined();
    const id = createHash("sha256")
      .update(Buffer.from(manifest.key, "base64"))
      .digest("hex")
      .slice(0, 32)
      .replace(/./g, (c) => String.fromCharCode(97 + Number.parseInt(c, 16)));
    expect(id).toBe(extensionId);
    expect(registration("chrome", "win32")).toBe(`HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`);
    expect(registration("edge", "win32")).toContain("Microsoft\\Edge");
    expect(registration("edge", "linux", home)).toContain("microsoft-edge");
    expect(registration("chrome", "darwin", home)).toContain("Chrome");
  });
});
