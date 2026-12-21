import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runBrowser } from "../src/browser/client.js";
import { decoder, frame } from "../src/browser/framing.js";
import { descriptorPath, extensionId, hostName, root, targets } from "../src/browser/protocol.js";
import { installAssets } from "../src/browser/setup.js";

const dir = mkdtempSync(join(tmpdir(), "mu-browser-"));

process.env.MUONROI_CLI_HOME = dir;
const manifest = join(root(), `${hostName}.json`);
installAssets(manifest, join(root(), "extension"));
const config = JSON.parse(readFileSync(manifest, "utf8"));
const binary = config.path;
assert.deepEqual(config.allowed_origins, [`chrome-extension://${extensionId}/`]);
assert.notEqual(spawnSync(binary, ["chrome-extension://other/"], { timeout: 5000 }).status, 0);
const host = spawn(binary, [`chrome-extension://${extensionId}/`], { stdio: ["pipe", "pipe", "inherit"] });
const deadline = setTimeout(() => {
  host.kill();
  throw new Error("Bridge smoke timeout");
}, 15000);
const queue: Array<(event: Record<string, string>) => void> = [];
const next = () => new Promise<Record<string, string>>((resolve) => queue.push(resolve));
host.stdout.on(
  "data",
  decoder(
    (data) => {
      const handle = queue.shift();
      assert(handle);
      handle(data as Record<string, string>);
    },
    (err) => {
      throw err;
    },
  ),
);
try {
  const info = await next();
  assert.equal(info.kind, "ready");
  const [tab] = targets();
  assert.equal(tab.target, info.target);
  const call = (signal?: AbortSignal) =>
    runBrowser(
      tab,
      { session: "fixture", model: "local", provider: "fixture", instance: "test", role: "orchestrator" },
      { action: "snapshot" },
      signal,
    );
  const descriptor = descriptorPath(tab.key, tab.expiry);
  const token = readFileSync(descriptor, "utf8");
  writeFileSync(descriptor, "invalid");
  await assert.rejects(call(), /connection|disconnected/);
  writeFileSync(descriptor, token);
  const output = call();
  const request = await next();
  assert.equal(request.kind, "request");
  await assert.rejects(call(), /busy/);
  host.stdin.write(frame({ id: "stale", ok: true, output: "bad" }));
  host.stdin.write(frame({ id: request.id, ok: true, output: "Tài liệu" }));
  assert.equal(await output, "Tài liệu");
  const controller = new AbortController();
  const aborted = call(controller.signal);
  const pending = await next();
  const cancel = next();
  controller.abort();
  await assert.rejects(aborted, /cancelled/);
  assert.deepEqual(await cancel, { kind: "cancel", id: pending.id });
  const disconnected = call();
  await next();
  const exit = once(host, "exit");
  host.stdin.end();
  await assert.rejects(disconnected, /connection|disconnected/);
  assert.equal((await exit)[0], 0);
  assert.deepEqual(targets(), []);
  console.log("Compiled native host passed origin, framing, busy, cancellation and disconnect.");
} finally {
  clearTimeout(deadline);
  if (host.exitCode === null) {
    host.kill();
    await once(host, "close");
  }
  await cleanup();
}
async function cleanup() {
  // Windows can hold the compiled image briefly after the child exit event.
  for (let attempt = 0; attempt <= 10; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      console.warn("[browser-smoke] temporary host cleanup failed", code, (err as Error).message);
      if (attempt === 10 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(code ?? "")) throw err;
      await delay(250);
    }
  }
}
