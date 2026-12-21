/**
 * Characterization goldens for the CLI entry (src/index.ts) — recorded on the UNSPLIT entry
 * (develop 78903ae3) before the cli-entry split moved any code, and never edited afterwards
 * (docs/superpowers/plans/2026-12-20-cli-entry-split.md).
 *
 * In-process coverage of src/index.ts is structurally 0 (importing it runs `program.parse()`), so
 * every golden spawns the real entry: the commander tree + process-listener registration order
 * (tree-dump probe), then one child per boot / dispatch / subcommand path the split moves.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import {
  type CliRun,
  type CliScenario,
  headlessMockStderr,
  MOCK_ANSWERED,
  runCli,
  TREE_DUMP,
} from "./cli-entry-golden.js";

const POSIX_SIGNALS = ["on:SIGINT", "on:SIGTERM", "on:SIGHUP", "on:SIGQUIT"];
const WIN_SIGNALS = ["on:SIGINT", "on:SIGTERM", "on:SIGBREAK"];

let workerModel: { id: string; provider: string };

function jobFile(root: string, cwd: string, extra: Record<string, unknown>): string {
  const jobPath = join(root, "job.json");
  writeFileSync(
    jobPath,
    JSON.stringify({
      id: "golden-job",
      agent: "general",
      kind: "task",
      description: "golden worker",
      prompt: "Reply PONG",
      cwd,
      model: "",
      sandboxMode: "off",
      maxToolRounds: 2,
      maxTokens: 1000,
      status: "running",
      startedAt: "2026-12-20T00:00:00.000Z",
      parentSessionId: "golden-parent",
      outputPath: join(root, "job.md"),
      ...extra,
    }),
  );
  return jobPath;
}

function readJob(root: string): Record<string, unknown> {
  const job = JSON.parse(readFileSync(join(root, "job.json"), "utf8")) as Record<string, unknown>;
  const keep = ["status", "error", "failureKind", "summary", "progress", "title"];
  const out: Record<string, unknown> = {};
  for (const k of keep) if (job[k] !== undefined) out[k] = job[k];
  out.md = existsSync(join(root, "job.md")) ? readFileSync(join(root, "job.md"), "utf8") : null;
  return out;
}

const SCENARIOS: Record<string, () => CliScenario> = {
  "smoke-boot-only": () => ({ args: ["--smoke-boot-only"] }),
  "mock-llm dir missing": () => ({ args: ["--mock-llm", "<CWD>/no-such-fixture", "-p", "hi"] }),
  "mock-llm dir without a model block": () => ({
    args: ["--mock-llm", "<CWD>/empty-fixture", "-p", "hi"],
    setup: (_root, cwd) => mkdirSync(join(cwd, "empty-fixture")),
  }),
  "directory that does not exist": () => ({ args: ["-d", "<CWD>/missing-dir", "-p", "hi"] }),
  "bad --format": () => ({ args: ["-p", "hi", "--format", "xml"] }),
  "bad --permission": () => ({ args: ["-p", "hi", "--permission", "root"] }),
  "headless without any key": () => ({ args: ["-p", "hi"] }),
  "headless with an unknown model": () => ({ args: ["-p", "hi", "-k", "FAKE", "-m", "golden-no-such-model"] }),
  // A prefix-detected provider gets past the startup key, so the catalog check prints its model list.
  "headless with a prefix-matched model missing from the catalog": () => ({
    args: ["-p", "hi", "-k", "FAKE", "-m", "gpt-golden-no-such-model"],
  }),
  "headless --max-tool-rounds 0": () => ({ args: ["-p", "hi", "-k", "FAKE", "--max-tool-rounds", "0"] }),
  "--verify with -p": () => ({ args: ["--verify", "-p", "hi", "-k", "FAKE"] }),
  "--verify with message args": () => ({ args: ["--verify", "extra", "-k", "FAKE"] }),
  "missing --council-answers file": () => ({
    args: ["-p", "hi", "-k", "FAKE", "--council-answers", "<CWD>/answers.json"],
  }),
  // The single-response fixture tests CLI output. Background discovery can
  // outlive PONG and emit cancellation diagnostics while the child exits.
  "headless text with mock LLM": () => ({
    env: { MUONROI_PIL_DISCOVERY: "0" },
    args: ["-p", "Reply PONG", "-k", "FAKE", "--mock-llm", MOCK_ANSWERED, "--max-tool-rounds", "3"],
  }),
  "headless json with mock LLM": () => ({
    env: { MUONROI_PIL_DISCOVERY: "0" },
    args: ["-p", "Reply PONG", "-k", "FAKE", "--mock-llm", MOCK_ANSWERED, "--format", "json"],
  }),
  "background job without a model": () => ({
    args: ["--background-task-file", "<CWD>/../job.json"],
    setup: (root, cwd) => jobFile(root, cwd, {}),
    readBack: (root) => readJob(root),
  }),
  "background job without a key": () => ({
    args: ["--background-task-file", "<CWD>/../job.json"],
    setup: (root, cwd) => jobFile(root, cwd, { modelId: workerModel.id }),
    readBack: (root) => readJob(root),
  }),
  "background job with mock LLM": () => ({
    args: ["--background-task-file", "<CWD>/../job.json", "--mock-llm", MOCK_ANSWERED],
    env: { MUONROI_BACKGROUND_PROVIDER: workerModel.provider, MUONROI_BACKGROUND_API_KEY: "FAKE" },
    setup: (root, cwd) => jobFile(root, cwd, { modelId: workerModel.id }),
    readBack: (root) => readJob(root),
  }),
  "background job file missing": () => ({ args: ["--background-task-file", "<CWD>/../no-job.json"] }),
  features: () => ({ args: ["features"] }),
  "features ideal": () => ({ args: ["features", "ideal"] }),
  "features unknown": () => ({ args: ["features", "golden-nope"] }),
  models: () => ({ args: ["models"] }),
  "usage (no subcommand)": () => ({ args: ["usage"] }),
  "cost-forensics (no subcommand)": () => ({ args: ["cost-forensics"] }),
  "self-verify --agentic without goal": () => ({ args: ["self-verify", "--agentic"] }),
  "self-verify --agentic with an unknown model": () => ({
    args: ["self-verify", "--agentic", "--goal", "g", "--llm", "golden-no-such-model"],
  }),
  "usage pil --json": () => ({ args: ["usage", "pil", "--json"] }),
  "usage report --json": () => ({ args: ["usage", "report", "--json"] }),
  "usage experience --json": () => ({ args: ["usage", "experience", "--json", "--limit", "5"] }),
  "usage security-audit --json": () => ({ args: ["usage", "security-audit", "--json"] }),
  "usage forensics --json": () => ({ args: ["usage", "forensics", "golden", "--json"] }),
  "usage flow-metrics --json": () => ({ args: ["usage", "flow-metrics", "golden", "--json"] }),
  "cost-forensics prompt-breakdown --latest": () => ({ args: ["cost-forensics", "prompt-breakdown", "--latest"] }),
  "keys list": () => ({ args: ["keys", "list"] }),
  "provider remove unknown": () => ({ args: ["provider", "remove", "golden-nope"] }),
  "share without Discord env": () => ({
    args: ["share", "bob"],
    env: { MUONROI_DISCORD_TOKEN: undefined, MUONROI_DISCORD_GUILD_ID: undefined },
  }),
  "keys set-chat unknown id": () => ({ args: ["keys", "set-chat", "golden-nope"] }),
  "provider list (none)": () => ({ args: ["provider", "list"] }),
  "ee stop-local without a brain": () => ({ args: ["ee", "stop-local"] }),
  "export-transcripts --dry-run": () => ({ args: ["export-transcripts", "--dry-run"] }),
  "reporter without --run": () => ({ args: ["reporter"] }),
};

const results = new Map<string, CliRun>();

beforeAll(async () => {
  await loadCatalog();
  const row = MODELS.find((r) => r.provider);
  if (!row?.provider) throw new Error("fixture catalog has no model with a provider");
  workerModel = { id: row.id, provider: row.provider };
  const names = Object.keys(SCENARIOS);
  // Bounded fan-out: a cold `bun src/index.ts` costs ~2s of CPU and the machine is shared.
  const queue = [...names];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let name = queue.shift(); name; name = queue.shift()) results.set(name, await runCli(SCENARIOS[name]()));
    }),
  );
}, 600_000);

let treeDoc: { registrations: string[]; parseCalls: number; tree: unknown } | undefined;

async function treeDump(): Promise<NonNullable<typeof treeDoc>> {
  if (treeDoc) return treeDoc;
  const run = await runCli({ args: [], script: TREE_DUMP });
  expect(run.code, run.stderr).toBe(0);
  treeDoc = JSON.parse(run.stdout) as NonNullable<typeof treeDoc>;
  return treeDoc;
}

describe("cli entry goldens", () => {
  it("keeps real errors when the mock reply races PIL cancellation", () => {
    const reason = "PIL supplement no longer belongs to the active turn";
    const failure = "[pil] pipeline failed (layer3-ee-injection): timeout";
    const late = "[llm-deadline] PIL preparation: abandoned call rejected after the race settled: ";
    const stderr = [
      "Session: <SID>",
      `[pil] preparation stopped: ${reason}`,
      `[pil] pipeline failed (layer3-ee-injection): ${reason} {"sessionId":"36b4ce37247e"}`,
      `[pil] phase observer failed (layer3-ee-injection/error): ${reason}`,
      `${late}${reason} {"label":"PIL preparation","deadlineMs":0,"stack":["Error: ${reason}"]}`,
      `${late}timeout`,
      failure,
      `[cli] ${reason}`,
      "",
    ].join("\n");
    expect(headlessMockStderr(stderr, 0)).toBe(`Session: <SID>\n${late}timeout\n${failure}\n[cli] ${reason}\n`);
    expect(headlessMockStderr(stderr, 1)).toBe(stderr);
    expect(headlessMockStderr(stderr, null)).toBe(stderr);
  });

  it("commander tree, option parsers and process-listener registration order", async () => {
    const doc = await treeDump();
    // The entry body's own registrations follow every import-time one: SIGTERM (exit cleanly), the two
    // crash handlers, the exit breadcrumb, then one listener per platform signal.
    const start = doc.registrations.lastIndexOf("on:uncaughtException") - 1;
    const tail = doc.registrations.slice(start);
    const signals = process.platform === "win32" ? WIN_SIGNALS : POSIX_SIGNALS;
    expect(tail).toEqual(["on:SIGTERM", "on:uncaughtException", "on:unhandledRejection", "on:exit", ...signals]);
    expect(doc.registrations.slice(0, start)).not.toContain("on:uncaughtException");
    expect(doc.parseCalls).toBe(1);
    expect(doc.tree).toMatchSnapshot();
  }, 120_000);

  // Import-time listeners come from dependencies (signal-exit style lists differ per platform): the
  // order they register in is pinned where it was recorded, as a check on module-evaluation order.
  it.runIf(process.platform === "win32")(
    "import-time process listeners (win32)",
    async () => {
      const doc = await treeDump();
      expect(doc.registrations.slice(0, doc.registrations.lastIndexOf("on:uncaughtException") - 1)).toMatchSnapshot();
    },
    120_000,
  );

  for (const name of Object.keys(SCENARIOS)) {
    it(name, () => {
      const run = results.get(name);
      expect(run, `${name} never ran`).toBeDefined();
      expect(run).toMatchSnapshot();
    });
  }
});
