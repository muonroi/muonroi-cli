/**
 * Spawn harness for the CLI-entry goldens (cli-entry-golden.test.ts): runs the real entry
 * (`bun src/index.ts …`) in a throwaway home + cwd and returns a normalized record — exit code,
 * stdout, stderr, the entry-owned rows of the child's application log (boot, crash and exit
 * records), and any files the scenario asks to read back. Every child gets the loopback fixture catalog
 * (vitest globalSetup), no provider keys and refused loopback endpoints: no network, no real settings.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bestEffortRemoveSync } from "../../__test-stubs__/cleanup.js";

const MODULE = "cli-entry-golden";
export const ENTRY = resolve("src/index.ts");
export const TREE_DUMP = resolve("src/cli/__tests__/fixtures/cli-tree-dump.ts");
export const MOCK_ANSWERED = resolve("tests/integration/fixtures/headless-exit-code/answered");
const RUN_BUDGET_MS = 120_000;
/** Refused loopback port: anything that tries the network fails fast and identically. */
const DEAD_URL = "http://127.0.0.1:9";

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Entry-owned application-log rows (cli / crash / breadcrumb), in order. */
  log: string[];
  files: Record<string, unknown>;
}

// The mock reply can finish while PIL is still enriching the turn. Only
// normalize the supplement's own cancellation, never a timeout or a CLI error.
export function headlessMockStderr(stderr: string, code: number | null): string {
  if (code !== 0) return stderr;
  const cancelled =
    /^\[pil\] (?:preparation stopped|pipeline failed \([\w-]+\)|phase observer failed \([\w-]+\/error\)): PIL supplement no longer belongs to the active turn(?: \{"sessionId":"[0-9a-f]{12}"\})?$/;
  // If the abort wins the deadline race, llm-deadline also logs the late
  // rejection with a stack whose locations vary with the build.
  const lateCancellation =
    '[llm-deadline] PIL preparation: abandoned call rejected after the race settled: PIL supplement no longer belongs to the active turn {"label":"PIL preparation","deadlineMs":0,';
  return stderr
    .split("\n")
    .filter((line) => !cancelled.test(line) && !line.startsWith(lateCancellation))
    .join("\n");
}

export interface CliScenario {
  args: string[];
  /** Extra env for the child (undefined deletes). */
  env?: Record<string, string | undefined>;
  /** Write files under the scenario root before the run (path relative to root). */
  setup?: (root: string, cwd: string) => void;
  /** Read back after the run; values are normalized like the streams. */
  readBack?: (root: string, cwd: string) => Record<string, unknown>;
  /** Spawn something other than the entry (the tree dump probe). */
  script?: string;
}

/** Path spellings of `dir` as they reach a stream: as given or realpath'd (macOS /private, 8.3 names), each native, forward-slashed and JSON-escaped. */
function spellings(dir: string): string[] {
  const forms = new Set([dir]);
  for (const real of [realpathSync, realpathSync.native]) {
    try {
      forms.add(real(dir));
    } catch (err) {
      console.error(`[${MODULE}] realpath of ${dir} failed: ${(err as Error).message}`);
    }
  }
  const out = new Set<string>();
  for (const f of forms) for (const s of [f.replace(/\\/g, "\\\\"), f, f.replace(/\\/g, "/")]) out.add(s);
  // Longest first so a prefix spelling never splits a longer one.
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Machine-independent form of a child's output: temp root / repo paths become tokens with forward
 * slashes, and wall-clock values (ISO and log-line times, epoch-ms timestamps), session ids and
 * stack frames (their file:line moves with the code) are dropped. Collaborator progress noise that
 * can race the turn (`[pil/…]` background lines) is removed.
 */
function normalize(text: string, root: string): string {
  let out = text.replace(/\r\n/g, "\n");
  for (const [dir, token] of [
    [root, "<ROOT>"],
    [resolve("."), "<REPO>"],
  ] as const) {
    for (const spelling of spellings(dir)) out = out.split(spelling).join(token);
  }
  return out
    .replace(/<(ROOT|REPO)>[^\s"'`)]*/g, (m) => m.replace(/\\+/g, "/"))
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\b/g, "<TS>")
    .replace(/\[\d{2}:\d{2}:\d{2}\.\d{3}\]/g, "[<CLOCK>]")
    .replace(/"timestamp":\d+/g, '"timestamp":"<N>"')
    .replace(/("sessionID":"|Session: )[0-9a-f]{12}/g, "$1<SID>")
    .split("\n")
    .filter((line) => !/^\s+at\s/.test(line) && !/^\[pil\//.test(line))
    .join("\n");
}

export function normalizeDeep(value: unknown, root: string): unknown {
  if (typeof value === "string") return normalize(value, root);
  if (Array.isArray(value)) return value.map((v) => normalizeDeep(v, root));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeDeep(v, root);
    return out;
  }
  return value;
}

/** Namespaces whose rows the entry itself writes (boot/crash/exit records); others are collaborator noise. */
const LOG_NAMESPACES = new Set(["cli", "crash", "breadcrumb"]);

/** `namespace message [label] exit=… tui=… signal=…` for every entry-owned app-log row, in order. */
function readAppLog(home: string): string[] {
  const logs = join(home, ".muonroi-cli", "logs");
  const rows: string[] = [];
  if (!existsSync(logs)) return rows;
  for (const file of readdirSync(logs).sort()) {
    for (const line of readFileSync(join(logs, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let row: { namespace?: string; message?: string; context?: Record<string, unknown> };
      try {
        row = JSON.parse(line);
      } catch (err) {
        console.error(`[${MODULE}] unparseable app-log line in ${file}: ${(err as Error).message}`);
        continue;
      }
      if (!row.namespace || !LOG_NAMESPACES.has(row.namespace)) continue;
      // Only the entry's own breadcrumbs (exit / signal records); a turn's markers belong to the agent.
      if (row.namespace === "breadcrumb" && !/^process\./.test(String(row.message))) continue;
      const ctx = row.context ?? {};
      const bits = [row.namespace, String(row.message ?? "").split("\n")[0]];
      if (ctx.label !== undefined) bits.push(`[${String(ctx.label)}]`);
      for (const key of ["exitCode", "tuiActive", "signal"])
        if (ctx[key] !== undefined) bits.push(`${key}=${String(ctx[key])}`);
      rows.push(bits.join(" "));
    }
  }
  return rows;
}

export async function runCli(scenario: CliScenario): Promise<CliRun> {
  const root = mkdtempSync(join(tmpdir(), "cli-entry-golden-"));
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(home, ".muonroi-cli", "user-settings.json"), "{}");
  try {
    scenario.setup?.(root, cwd);
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env))
      if (!/(_API_KEY|_TOKEN|_SECRET)$/i.test(k) || k === "MUONROI_CATALOG_API_KEY") env[k] = v;
    for (const k of ["MUONROI_MODEL", "MUONROI_EE_DEBUG", "MUONROI_DEBUG", "MUONROI_MOCK_MODEL_DUMP"]) delete env[k];
    Object.assign(env, {
      NODE_ENV: "test",
      HOME: home,
      USERPROFILE: home,
      MUONROI_CLI_HOME: join(home, ".muonroi-cli"),
      MUONROI_ENV_FILE: join(home, ".env"),
      MUONROI_AUTH_DIR: join(home, "auth"),
      MUONROI_BASE_URL: `${DEAD_URL}/v1`,
      MUONROI_EE_BASE_URL: DEAD_URL,
      MUONROI_COUNCIL_BREADCRUMBS: "1",
      MUONROI_TEST_NO_PERSIST: "1",
    });
    for (const [k, v] of Object.entries(scenario.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const argv = [scenario.script ?? ENTRY, ...scenario.args.map((a) => a.replace("<CWD>", cwd))];
    const child = spawn("bun", argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    const code = await new Promise<number | null>((done, fail) => {
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error(`[${MODULE}] ${argv.join(" ")} did not exit within ${RUN_BUDGET_MS}ms: ${stdout}${stderr}`));
      }, RUN_BUDGET_MS - 5_000);
      child.once("error", fail);
      child.once("close", (c) => {
        clearTimeout(timer);
        done(c);
      });
    });
    const log = readAppLog(home);
    const files = scenario.readBack
      ? (normalizeDeep(scenario.readBack(root, cwd), root) as Record<string, unknown>)
      : {};
    return {
      code,
      stdout: normalize(stdout, root),
      stderr:
        scenario.args.includes(MOCK_ANSWERED) && scenario.args.includes("-p")
          ? headlessMockStderr(normalize(stderr, root), code)
          : normalize(stderr, root),
      log: log.map((row) => normalize(row, root)),
      files,
    };
  } finally {
    bestEffortRemoveSync(root, "cli-entry-golden root");
  }
}
