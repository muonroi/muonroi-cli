/**
 * CLI boot with a disabled default/preferred model (user report: "crashes immediately when the
 * default model is disabled"). Before the fix every case below printed
 * `Unhandled rejection: Error: Preferred orchestrator model "<id>" is disabled.` (or the bare
 * getFirstCatalogModel error when every provider was disabled) plus a stack, and exited 1 before the
 * session started.
 *
 * Ambient pins (MUONROI_MODEL, project `model`, user `defaultModel`) that are disabled fall back to an
 * enabled model with ONE notice on stderr. An explicit `-m` stays strict: one clean line, exit 1. Every
 * child runs against a temp home, the loopback fixture catalog (vitest globalSetup) and a refused
 * loopback endpoint, with no provider keys: no real settings, no network.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../__test-stubs__/cleanup.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { isWorkerModelEligible } from "../../orchestrator/orchestration-policy.js";
import { ALL_PROVIDER_IDS } from "../../providers/types.js";

const RUN_BUDGET_MS = 90_000;
let seed: { id: string; provider: string };

beforeAll(async () => {
  await loadCatalog();
  // A provider with two eligible rows, so disabling one leaves an enabled fallback.
  const row = MODELS.find(
    (r) =>
      r.provider &&
      isWorkerModelEligible(r) &&
      MODELS.some((o) => o.provider === r.provider && o.id !== r.id && isWorkerModelEligible(o)),
  );
  if (!row?.provider) throw new Error("fixture catalog has no provider with two eligible models");
  seed = { id: row.id, provider: row.provider };
});

interface Run {
  code: number | null;
  output: string;
  /** The child's application log (MUONROI_CLI_HOME/logs/*.jsonl), read before the home is removed. */
  log: string;
}

async function runCli(opts: {
  user: Record<string, unknown>;
  project?: Record<string, unknown>;
  envModel?: string;
  args: string[];
}): Promise<Run> {
  const home = mkdtempSync(join(tmpdir(), "ddm-cli-home-"));
  const cwd = join(home, "cwd");
  mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(home, ".muonroi-cli", "user-settings.json"), JSON.stringify(opts.user));
  if (opts.project) {
    mkdirSync(join(cwd, ".muonroi-cli"));
    writeFileSync(join(cwd, ".muonroi-cli", "settings.json"), JSON.stringify(opts.project));
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!/_API_KEY$/i.test(k) || k === "MUONROI_CATALOG_API_KEY") env[k] = v;
  delete env.MUONROI_MODEL;
  Object.assign(env, {
    NODE_ENV: "test",
    HOME: home,
    USERPROFILE: home,
    MUONROI_CLI_HOME: join(home, ".muonroi-cli"),
    MUONROI_ENV_FILE: join(home, ".env"),
    MUONROI_AUTH_DIR: join(home, "auth"),
    MUONROI_API_KEY: "ddm-dummy-key",
    MUONROI_BASE_URL: "http://127.0.0.1:9/v1",
    ...(opts.envModel ? { MUONROI_MODEL: opts.envModel } : {}),
  });
  try {
    const child = spawn("bun", [resolve("src/index.ts"), ...opts.args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d.toString();
    });
    child.stderr.on("data", (d) => {
      output += d.toString();
    });
    const code = await new Promise<number | null>((done, fail) => {
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error(`CLI did not exit within ${RUN_BUDGET_MS}ms: ${output}`));
      }, RUN_BUDGET_MS - 5_000);
      child.once("error", fail);
      child.once("close", (c) => {
        clearTimeout(timer);
        done(c);
      });
    });
    const logs = join(home, ".muonroi-cli", "logs");
    const log = existsSync(logs)
      ? readdirSync(logs)
          .map((f) => readFileSync(join(logs, f), "utf8"))
          .join("\n")
      : "";
    return { code, output, log };
  } finally {
    bestEffortRemoveSync(home, "ddm cli home");
  }
}

const HEADLESS = ["-p", "hi", "--max-tool-rounds", "1"];
const noCrash = (run: Run) => {
  expect(run.output).not.toContain("Unhandled rejection");
  expect(run.output).not.toMatch(/^\s+at\s/m);
};
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("CLI boot with a disabled default model", () => {
  it.each([
    ["user defaultModel", (id: string) => ({ user: { defaultModel: id } })],
    ["MUONROI_MODEL", (id: string) => ({ user: {}, envModel: id })],
    ["project model pin", (id: string) => ({ user: {}, project: { model: id } })],
  ] as const)(
    "a disabled %s falls back to an enabled model with one notice and starts the session",
    async (_label, shape) => {
      const s = shape(seed.id) as {
        user: Record<string, unknown>;
        project?: Record<string, unknown>;
        envModel?: string;
      };
      const run = await runCli({
        ...s,
        user: { ...s.user, defaultProvider: seed.provider, disabledModels: [seed.id] },
        args: HEADLESS,
      });

      noCrash(run);
      expect(run.output).not.toContain("Preferred orchestrator model");
      expect(count(run.output, `Configured model "${seed.id}"`)).toBe(1);
      expect(run.output).toContain("Re-enable it in /providers");
      // The session started (headless progress prelude), instead of dying at Agent construction.
      expect(run.output).toContain("Processing...");
    },
    RUN_BUDGET_MS,
  );

  it(
    "every provider disabled: one clean line, exit 1",
    async () => {
      const run = await runCli({ user: { disabledProviders: [...ALL_PROVIDER_IDS] }, args: HEADLESS });

      noCrash(run);
      expect(run.code).toBe(1);
      expect(run.output).toContain(
        "Every catalog model is disabled. Re-enable a provider in /providers or edit disabledProviders in user-settings.json.",
      );
    },
    RUN_BUDGET_MS,
  );

  it(
    "a non-model constructor error is one console line, with the full stack in the crash log",
    async () => {
      // A missing --session fails inside the Agent constructor (openSession), not in model resolution.
      const run = await runCli({ user: {}, args: ["--session", "ddm-missing-session", ...HEADLESS] });

      noCrash(run);
      expect(run.code).toBe(1);
      expect(run.output).toContain('Session "ddm-missing-session" was not found.');
      const boot = run.log
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => JSON.stringify(entry).includes('"BOOT"'));
      expect(boot, run.log).toBeDefined();
      expect(JSON.stringify(boot)).toContain("ddm-missing-session");
      // The stack the console line omits: at least one "at <frame>" line.
      expect(JSON.stringify(boot)).toMatch(/\\n\s+at /);
    },
    RUN_BUDGET_MS,
  );

  it(
    "an explicit -m on a disabled model stays strict: one clean line, exit 1",
    async () => {
      const run = await runCli({
        user: { defaultProvider: seed.provider, disabledModels: [seed.id] },
        args: ["-m", seed.id, ...HEADLESS],
      });

      noCrash(run);
      expect(run.code).toBe(1);
      expect(run.output).toContain(`Preferred orchestrator model "${seed.id}" is disabled`);
      expect(run.output).not.toContain("Processing...");
    },
    RUN_BUDGET_MS,
  );
});
