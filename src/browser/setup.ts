import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { endpoints, extensionId, hostName, root, targets } from "./protocol.js";

const files = ["manifest.json", "background.js", "panel.html", "panel.css", "panel.js", "grants.js", "page.js"];
const browsers = ["chrome", "edge"] as const;
type Browser = (typeof browsers)[number];

export function registration(browser: Browser, platform: NodeJS.Platform = process.platform, home = homedir()) {
  const chrome = browser === "chrome";
  if (platform === "win32")
    return `HKCU\\Software\\${chrome ? "Google\\Chrome" : "Microsoft\\Edge"}\\NativeMessagingHosts\\${hostName}`;
  const file = `${hostName}.json`;
  if (platform === "darwin")
    return join(
      home,
      "Library/Application Support",
      chrome ? "Google/Chrome" : "Microsoft Edge",
      "NativeMessagingHosts",
      file,
    );
  if (platform === "linux")
    return join(home, ".config", chrome ? "google-chrome" : "microsoft-edge", "NativeMessagingHosts", file);
  throw new Error("Unsupported native messaging platform.");
}

function registry(args: string[]) {
  const result = spawnSync("reg.exe", args, { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  return result;
}
function registered(browser: Browser, manifest: string) {
  const path = registration(browser);
  if (process.platform === "win32") {
    const result = registry(["query", path, "/ve"]);
    if (result.status !== 0) return "missing";
    return result.stdout.trim().toLowerCase().endsWith(manifest.toLowerCase()) ? "installed" : "foreign";
  }
  if (!existsSync(path)) return "missing";
  const current = JSON.parse(readFileSync(path, "utf8"));
  return current.path === hostPath() ? "installed" : "foreign";
}
function hostPath() {
  return join(root(), process.platform === "win32" ? "host.exe" : "host");
}
function updateRegistration(browser: Browser, manifest: string, install: boolean) {
  const path = registration(browser);
  if (process.platform === "win32") {
    const result = registry(
      install ? ["add", path, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"] : ["delete", path, "/ve", "/f"],
    );
    if (result.status !== 0) throw new Error(`Registration failed for ${browser} ${result.stderr}`);
  } else if (install) {
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(manifest, path);
  } else rmSync(path);
}

export function installAssets(manifest: string, extension: string) {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = existsSync(join(here, "host.ts"));
  const assets = resolve(here, source ? "../.." : "../../..", "browser-extension");
  if (!existsSync(join(assets, "manifest.json")))
    throw new Error("Use the full Bun source or npm distribution for browser install.");
  const key = JSON.parse(readFileSync(join(assets, "manifest.json"), "utf8")).key;
  const id = createHash("sha256")
    .update(Buffer.from(key, "base64"))
    .digest("hex")
    .slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  if (id !== extensionId) throw new Error("Browser package identity mismatch.");
  mkdirSync(extension, { recursive: true, mode: 0o700 });
  mkdirSync(endpoints(), { recursive: true, mode: 0o700 });
  const build = spawnSync(
    process.execPath,
    ["build", "--compile", join(here, source ? "host.ts" : "host.js"), "--outfile", hostPath()],
    { encoding: "utf8", windowsHide: true },
  );
  if (build.status !== 0)
    throw new Error(`Bun host build failed. Close any open panels. ${build.error?.message || build.stderr}`);
  for (const file of files) copyFileSync(join(assets, file), join(extension, file));
  writeFileSync(
    manifest,
    JSON.stringify(
      {
        name: hostName,
        description: "Muonroi tab bridge",
        path: hostPath(),
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

export function setupBrowser(action: string, target: string) {
  if (!["install", "uninstall", "status"].includes(action) || !["chrome", "edge", "both"].includes(target))
    throw new Error("Use browser install|uninstall|status --target chrome|edge|both");
  const selected = browsers.filter((browser) => target === "both" || target === browser);
  const manifest = join(root(), `${hostName}.json`);
  const extension = join(root(), "extension");
  const open = existsSync(endpoints()) ? targets() : [];
  if (action !== "status" && open.length) throw new Error("Close the browser sharing panels first.");
  if (action !== "status" && selected.some((browser) => registered(browser, manifest) === "foreign"))
    throw new Error("Another installation owns this native host. Registration unchanged.");
  if (action === "install") installAssets(manifest, extension);
  for (const browser of selected) {
    if (action === "install") updateRegistration(browser, manifest, true);
    if (action === "uninstall" && registered(browser, manifest) === "installed")
      updateRegistration(browser, manifest, false);
  }
  if (action === "uninstall" && browsers.every((browser) => registered(browser, manifest) !== "installed")) {
    for (const file of [hostPath(), manifest, ...files.map((f) => join(extension, f))]) rmSync(file, { force: true });
  }
  const status = selected.map((browser) => `${browser} · ${registered(browser, manifest)}`);
  if (existsSync(manifest)) status.push(`Extension folder · ${extension}`, `Active tab targets · ${open.length}`);
  if (action === "install")
    status.push(
      "Open the browser extensions page, enable Developer mode and choose Load unpacked. Select the folder above, then click Muonroi on a tab.",
    );
  if (action === "uninstall") status.push("Remove Muonroi Browser from the browser extensions page.");
  return status.join("\n");
}
