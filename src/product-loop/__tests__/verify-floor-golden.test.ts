/**
 * Golden characterization of `verify-floor.ts`, recorded on the UNSPLIT module
 * (plan: docs/superpowers/plans/2026-12-20-verify-floor-split.md) so the split can
 * prove it changed nothing observable.
 *
 * REAL child processes in REAL temp directories (`node -e …` one-liners, a real
 * `git` repo where identity matters), like `verify-floor.test.ts`. Each scenario
 * records, in order: every progress beat, every `logger` warn / error / info line
 * (first line, scrubbed), then the result. Scrubbed so the snapshot holds on any
 * machine: the temp root and the scenario dir (raw, `realpath`, native, both slash
 * styles) -> `<TMP>` / `<CWD>`, every elapsed figure -> `N`, git hashes, ISO times,
 * and the stderr tail git prints on failure. The two "did not close its pipes"
 * warnings are dropped: whether a killed tree releases its pipes within 2s is a
 * property of the host, not of the code under test.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import { VERIFY_BASELINE_VERSION } from "../verify-baseline.js";
import {
  applyVerifyFloor,
  areFloorTestsEnabled,
  areStyleGatesBlocking,
  captureVerifyFloorBaseline,
  type FloorCheck,
  type FloorProgress,
  foldMeasuredCoverage,
  getFloorTimeoutMs,
  isFloorEnabled,
  isStyleGate,
  readBaselineVerifyCostMs,
  readGitIdentity,
  resolveFloorCommands,
  resolveFloorEcosystem,
  runFloorCommand,
  runVerifyFloor,
  type VerifyFloorResult,
} from "../verify-floor.js";

const toggles = vi.hoisted(() => ({
  recipesThrow: false,
  coverageThrow: false,
  /** Replace the probed recipe's build/test commands and ecosystem (blank-entry handling). */
  recipePatch: null as null | { buildCommands: string[]; testCommands: string[]; ecosystem: string },
  probes: 0,
}));

// Pass-through spies on two collaborators, by path: they pin that the modules calling
// them still import them through these specifiers, and reach the two discovery
// catches and the coverage-parser catch.
vi.mock("../../verify/recipes.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../verify/recipes.js")>();
  return {
    ...orig,
    inferVerifyProjectProfile: vi.fn((...a: Parameters<typeof orig.inferVerifyProjectProfile>) => {
      toggles.probes += 1;
      if (toggles.recipesThrow) throw new Error("profile probe exploded");
      const profile = orig.inferVerifyProjectProfile(...a);
      return toggles.recipePatch ? { ...profile, recipe: { ...profile.recipe, ...toggles.recipePatch } } : profile;
    }),
  };
});
vi.mock("../../verify/coverage-parsers.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../verify/coverage-parsers.js")>();
  return {
    ...orig,
    extractCoverageFromOutput: vi.fn((...a: Parameters<typeof orig.extractCoverageFromOutput>) => {
      if (toggles.coverageThrow) throw new Error("coverage grammar exploded");
      return orig.extractCoverageFromOutput(...a);
    }),
  };
});

const ENV_KEYS = [
  "MUONROI_SPRINT_VERIFY_FLOOR",
  "MUONROI_SPRINT_FLOOR_TESTS",
  "MUONROI_SPRINT_FLOOR_TIMEOUT_MS",
  "MUONROI_SPRINT_FLOOR_STYLE_GATES",
  "MUONROI_SPRINT_FLOOR_BASELINE",
  "MUONROI_FLOOR_BASELINE_DIR",
  "GIT_CEILING_DIRECTORIES",
] as const;
const savedEnv: Record<string, string | undefined> = {};

let root: string;
let cwd: string;
let trace: string[];

function variants(p: string): string[] {
  const out = new Set<string>();
  const forms = existsSync(p) ? [p, realpathSync(p), realpathSync.native(p)] : [p];
  for (const v of forms) {
    out.add(v);
    out.add(v.replace(/\\/g, "/"));
    out.add(v.replace(/\//g, "\\"));
    // JSON-escaped form (a Windows path inside JSON.stringify output).
    out.add(v.replace(/\//g, "\\").replace(/\\/g, "\\\\"));
  }
  return [...out].filter(Boolean).sort((a, b) => b.length - a.length);
}

function scrub(text: string): string {
  let s = text;
  for (const v of variants(cwd)) s = s.split(v).join("<CWD>");
  for (const v of variants(root)) s = s.split(v).join("<ROOT>");
  for (const v of variants(tmpdir())) s = s.split(v).join("<TMP>");
  return (
    s
      // Path separators after a placeholder (raw or JSON-escaped) -> "/", so Windows and POSIX agree.
      .replace(
        /<(CWD|ROOT|TMP)>((?:\\{1,2}[^\\\s"'`<>:,]+)+)/g,
        (_m, tag: string, rest: string) => `<${tag}>${rest.replace(/\\{1,2}/g, "/")}`,
      )
      // The OS's own wording for a failed write (EEXIST on win32, ENOTDIR on POSIX).
      .replace(/\bE[A-Z]{3,}: [^\n"]*?(?= —|"|\n|$)/gm, "<fs-error>")
      .replace(/\((\d+)ms\)/g, "(Nms)")
      .replace(/"elapsedMs": \d+/g, '"elapsedMs": "N"')
      .replace(/\b[0-9a-f]{64}\b/g, "<SHA256>")
      .replace(/\b[0-9a-f]{40}\b/g, "<SHA>")
      .replace(/\bcommit [0-9a-f]{7,39}\b/g, "commit <SHA>")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<ISO>")
      .replace(/(exited -?\d+ in <CWD>): [^\n]*/g, "$1: <stderr>")
      .replace(/(exited -?\d+): [^\n]*/g, "$1: <stderr>")
  );
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  root = mkdtempSync(join(tmpdir(), "vf-golden-"));
  cwd = join(root, "proj");
  mkdirSync(cwd);
  process.env.MUONROI_FLOOR_BASELINE_DIR = join(root, "witness-home");
  // No scenario may see a repository above its temp dir (a runner's temp can sit inside one).
  process.env.GIT_CEILING_DIRECTORIES = root;
  trace = [];
  toggles.recipesThrow = false;
  toggles.coverageThrow = false;
  toggles.recipePatch = null;
  toggles.probes = 0;
  for (const level of ["warn", "error", "info"] as const) {
    vi.spyOn(logger, level).mockImplementation(((_cat: string, msg: string) => {
      if (/did not close its pipes/.test(msg)) return;
      trace.push(`logger.${level} ${scrub(String(msg).split("\n")[0])}`);
    }) as never);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// ── fixtures ────────────────────────────────────────────────────────────────

const node = (js: string): string => `node -e "${js}"`;
const OK = node("process.exit(0)");
/** Fails with the comma-separated test ids in fails.txt (vitest FAIL lines); passes when it is empty. */
const TESTS_FROM_FILE = node(
  "const f=require('fs').readFileSync('fails.txt','utf8').trim(); console.log('Tests 4 run'); console.log('All files | 72.5 | 70 |'); if(f){f.split(',').forEach(function(n){console.log(' FAIL  '+n)}); process.exit(1)}",
);
/** Fails with build.txt's contents on stderr when it is non-empty. */
const BUILD_FROM_FILE = node(
  "const e=require('fs').readFileSync('build.txt','utf8').trim(); if(e){console.error(e); process.exit(2)}",
);
const TEST_COVERAGE_OK = node("console.log('Tests 3 passed'); console.log('All files | 85.5 | 80 |')");
const TEST_UNNAMED_FAIL = node("console.log('boom, no names'); process.exit(1)");
const TEST_NO_TESTS = node("console.log('No test files found, exiting with code 0')");
const TEST_MISSING_MODULE = node("console.error('Error: Cannot find module vitest-not-real'); process.exit(1)");
const SLEEP = node("setTimeout(function(){}, 20000)");
/** Fails WITHOUT naming a test when mode.txt says "unnamed"; passes otherwise. */
const UNNAMED_FROM_FILE = node(
  "if(require('fs').readFileSync('mode.txt','utf8').trim()==='unnamed'){console.log('it broke somewhere'); process.exit(1)}",
);
/** 27 named failures behind 5000 chars of noise (tail truncation + the 25-name cap). */
const LONG_FAIL = node(
  "console.log('x'.repeat(5000)); for(var i=0;i<27;i++){console.log(' FAIL  long > t'+i)} process.exit(1)",
);

function writeFiles(files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body, "utf8");
}

function writePkg(scripts: Record<string, string>): void {
  writeFiles({
    "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", scripts }),
    "bun.lock": "",
  });
}

function git(...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initRepo(): void {
  git("init", "-q", "-b", "main");
  git("config", "user.email", "vf@test.local");
  git("config", "user.name", "VF golden");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
}

const progress = (p: FloorProgress): void => {
  const exitCode = p.command === SLEEP && p.phase === "done" ? "<killed>" : p.exitCode;
  trace.push(
    `progress ${scrub(JSON.stringify({ ...p, exitCode, elapsedMs: p.elapsedMs === undefined ? undefined : "N" }))}`,
  );
};

/**
 * A killed gate's exit code is the host's, not the code's: win32 `taskkill` leaves 1,
 * a POSIX SIGKILL leaves null. Normalized wherever a check says it was killed.
 */
function killedExit(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    if ((o.timedOut === true || o.spawnError === "aborted") && "exitCode" in o) return { ...o, exitCode: "<killed>" };
  }
  return value;
}

function render(result: unknown): string {
  return `${trace.join("\n")}\nprofile probes: ${toggles.probes}\n--- result ---\n${scrub(JSON.stringify(result, killedExit, 2))}`;
}

async function floor(opts: Partial<Parameters<typeof runVerifyFloor>[0]> = {}): Promise<string> {
  const r: VerifyFloorResult = await runVerifyFloor({
    cwd,
    forceEnable: true,
    timeoutMs: 30_000,
    witnessPath: null,
    onProgress: progress,
    ...opts,
  });
  return render(r);
}

// ── runVerifyFloor ──────────────────────────────────────────────────────────

describe("verify-floor golden: runVerifyFloor", () => {
  it("disabled by env", async () => {
    process.env.MUONROI_SPRINT_VERIFY_FLOOR = "0";
    expect(await floor({ forceEnable: undefined, commandsOverride: { build: [OK], test: [] } })).toMatchSnapshot();
  });

  it("no commands discovered", async () => {
    expect(await floor({ commandsOverride: { build: [], test: [] } })).toMatchSnapshot();
  });

  it("no commands once the test tier is skipped", async () => {
    process.env.MUONROI_SPRINT_FLOOR_TESTS = "0";
    expect(await floor({ commandsOverride: { build: [], test: [TEST_COVERAGE_OK] } })).toMatchSnapshot();
  });

  it("pass with measured coverage (ecosystem from disk), absolute rule", async () => {
    writePkg({ test: "vitest run" });
    expect(await floor({ commandsOverride: { build: [OK], test: [TEST_COVERAGE_OK] } })).toMatchSnapshot();
  });

  it("pass with the test tier skipped", async () => {
    process.env.MUONROI_SPRINT_FLOOR_TESTS = "0";
    expect(await floor({ commandsOverride: { build: [OK], test: [TEST_COVERAGE_OK] } })).toMatchSnapshot();
  });

  it("discovered commands (no override): bun scripts, style gate filtered", async () => {
    writePkg({ build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"', lint: "x" });
    expect(await floor({ timeoutMs: undefined })).toMatchSnapshot();
  });

  it("build broken, no baseline: stops before the tests", async () => {
    writeFiles({ "build.txt": "src/a.ts(1,1): error TS2304: Cannot find name 'x'." });
    expect(await floor({ commandsOverride: { build: [BUILD_FROM_FILE], test: [OK] } })).toMatchSnapshot();
  });

  it("tests fail, no baseline: absolute rule names every failure", async () => {
    writeFiles({ "fails.txt": "suite > a,suite > b" });
    expect(await floor({ commandsOverride: { build: [], test: [TESTS_FROM_FILE] } })).toMatchSnapshot();
  });

  it("unnamed test failure", async () => {
    expect(await floor({ commandsOverride: { build: [], test: [TEST_UNNAMED_FAIL] } })).toMatchSnapshot();
  });

  it("zero tests executed", async () => {
    expect(await floor({ commandsOverride: { build: [], test: [TEST_NO_TESTS] } })).toMatchSnapshot();
  });

  it("gate could not run", async () => {
    expect(await floor({ commandsOverride: { build: [], test: [TEST_MISSING_MODULE] } })).toMatchSnapshot();
  });

  it("timed-out gate", async () => {
    expect(await floor({ timeoutMs: 700, commandsOverride: { build: [], test: [SLEEP] } })).toMatchSnapshot();
  });
});

describe("verify-floor golden: baseline capture + delta", () => {
  const commands = { build: [BUILD_FROM_FILE], test: [TESTS_FROM_FILE] };

  async function capture(runId: string, extra: Record<string, unknown> = {}): Promise<void> {
    const r = await captureVerifyFloorBaseline({
      cwd,
      runId,
      baselinePath: join(root, "in-tree", "verify-baseline.json"),
      witnessPath: join(root, "witness", `${runId}.json`),
      commandsOverride: commands,
      onProgress: progress,
      ...extra,
    });
    trace.push(`captured ${scrub(JSON.stringify(r, null, 2))}`);
  }

  const gated = (runId: string) => ({
    commandsOverride: commands,
    baselinePath: join(root, "in-tree", "verify-baseline.json"),
    witnessPath: join(root, "witness", `${runId}.json`),
    runId,
  });

  it("git repo, red tests at baseline: tolerated, regression, fixed", async () => {
    writeFiles({ "build.txt": "", "fails.txt": "suite > a,suite > b", "src.txt": "v1\n" });
    initRepo();
    writeFiles({ "dirty.txt": "uncommitted\n" });
    await capture("run-delta");
    trace.push("== same failures");
    const same = await floor(gated("run-delta"));
    trace.length = 0;
    writeFiles({ "fails.txt": "suite > a,suite > c", "src.txt": "v2\n" });
    const regressed = await floor(gated("run-delta"));
    trace.length = 0;
    writeFiles({ "fails.txt": "" });
    const fixedAll = await floor(gated("run-delta"));
    expect(`${same}\n=====\n${regressed}\n=====\n${fixedAll}`).toMatchSnapshot();
  });

  it("build red at baseline: pre-existing, run-introduced, never broken", async () => {
    writeFiles({ "build.txt": "src/a.ts(1,1): error TS2304: Cannot find name 'x'.", "fails.txt": "" });
    initRepo();
    // Dirty at capture, so attribution compares error sets instead of trusting a clean tree.
    writeFiles({ "scratch.txt": "untracked\n" });
    await capture("run-build");
    trace.push("== same error");
    const same = await floor(gated("run-build"));
    trace.length = 0;
    writeFiles({ "build.txt": "src/b.ts(2,2): error TS2322: Type mismatch." });
    git("add", "-A");
    const introduced = await floor(gated("run-build"));
    trace.length = 0;
    writeFiles({ "build.txt": "" });
    const green = await floor(gated("run-build"));
    expect(`${same}\n=====\n${introduced}\n=====\n${green}`).toMatchSnapshot();
  });

  it("capture: a red first build skips the remaining build commands and the tests", async () => {
    writeFiles({ "build.txt": "error TS1005: ';' expected.", "fails.txt": "" });
    const r = await captureVerifyFloorBaseline({
      cwd,
      runId: "run-red-first",
      baselinePath: join(root, "in-tree", "r.json"),
      witnessPath: null,
      commandsOverride: { build: [BUILD_FROM_FILE, OK], test: [TESTS_FROM_FILE] },
      onProgress: progress,
    });
    expect(render(r)).toMatchSnapshot();
  });

  it("legacy baseline without a build errorSet: changed files decide, already-dirty ones excluded", async () => {
    writeFiles({ "build.txt": "build broke in widget.ts somewhere", "fails.txt": "", "widget.ts": "v1\n" });
    initRepo();
    writeFiles({ "widget.ts": "v2 dirty before the run\n" });
    const inTree = join(root, "in-tree", "legacy.json");
    await captureVerifyFloorBaseline({
      cwd,
      runId: "run-legacy",
      baselinePath: inTree,
      witnessPath: null,
      commandsOverride: commands,
    });
    const rec = JSON.parse(readFileSync(inTree, "utf8"));
    for (const r of rec.results) delete r.errorSet;
    writeFileSync(inTree, JSON.stringify(rec), "utf8");
    trace.length = 0;
    const unattributable = await floor({ commandsOverride: commands, baselinePath: inTree, runId: "run-legacy" });
    trace.length = 0;
    writeFiles({ "build.txt": "build broke in gadget.ts now", "gadget.ts": "new\n" });
    git("add", "gadget.ts");
    const introduced = await floor({ commandsOverride: commands, baselinePath: inTree, runId: "run-legacy" });
    expect(`${unattributable}\n=====\n${introduced}`).toMatchSnapshot();
  });

  it("build green at baseline, broken now", async () => {
    writeFiles({ "build.txt": "", "fails.txt": "" });
    await capture("run-broke");
    writeFiles({ "build.txt": "error TS1005: ';' expected." });
    expect(await floor(gated("run-broke"))).toMatchSnapshot();
  });

  it("unattributable test failure at baseline poisons it", async () => {
    writeFiles({ "build.txt": "", "fails.txt": "" });
    const unnamed = { build: [OK], test: [TEST_UNNAMED_FAIL] };
    await captureVerifyFloorBaseline({
      cwd,
      runId: "run-poison",
      baselinePath: join(root, "in-tree", "b.json"),
      witnessPath: null,
      commandsOverride: unnamed,
      onProgress: progress,
    }).then((r) => trace.push(`captured ${scrub(JSON.stringify(r, null, 2))}`));
    expect(
      await floor({
        commandsOverride: unnamed,
        baselinePath: join(root, "in-tree", "b.json"),
        runId: "run-poison",
      }),
    ).toMatchSnapshot();
  });

  it("default witness path from the run id (MUONROI_FLOOR_BASELINE_DIR), flowDir destination", async () => {
    writeFiles({ "build.txt": "", "fails.txt": "suite > a" });
    await capture("run-default", { baselinePath: undefined, witnessPath: undefined, flowDir: join(root, "flow") });
    expect(await floor({ commandsOverride: commands, witnessPath: undefined, runId: "run-default" })).toMatchSnapshot();
  });

  it("witness write fails: logged, in-tree copy still written", async () => {
    writeFiles({ "build.txt": "", "fails.txt": "", blocker: "a file, not a dir" });
    await capture("run-wfail", { witnessPath: join(cwd, "blocker", "w.json") });
    expect(trace.join("\n")).toMatchSnapshot();
  });

  it("in-tree write fails: logged and thrown", async () => {
    writeFiles({ "build.txt": "", "fails.txt": "", blocker: "a file, not a dir" });
    const err = await captureVerifyFloorBaseline({
      cwd,
      runId: "run-ifail",
      baselinePath: join(cwd, "blocker", "b.json"),
      witnessPath: null,
      commandsOverride: commands,
    }).then(
      () => "resolved",
      (e: Error) => `threw ${e.constructor.name}`,
    );
    trace.push(err);
    expect(trace.join("\n")).toMatchSnapshot();
  });

  it("no destination: throws before running anything", async () => {
    const err = await captureVerifyFloorBaseline({ cwd, runId: "run-none", commandsOverride: commands }).then(
      () => "resolved",
      (e: Error) => `threw ${e.message}`,
    );
    trace.push(err);
    expect(trace.join("\n")).toMatchSnapshot();
  });
});

// ── runFloorCommand, git identity, cost read, pure helpers ─────────────────

describe("verify-floor golden: more failure shapes", () => {
  it("long output: tail truncated, failures beyond the name cap counted", async () => {
    expect(await floor({ commandsOverride: { build: [], test: [LONG_FAIL] } })).toMatchSnapshot();
  });

  it("green baseline, unnamed failure now: test-unattributable", async () => {
    const cmds = { build: [], test: [UNNAMED_FROM_FILE] };
    writeFiles({ "mode.txt": "green" });
    const r = await captureVerifyFloorBaseline({
      cwd,
      runId: "run-unattr",
      baselinePath: join(root, "in-tree", "u.json"),
      witnessPath: null,
      commandsOverride: cmds,
    });
    trace.push(`captured unattributable=${r.baseline.unattributable} failing=${r.baseline.failingTests.length}`);
    writeFiles({ "mode.txt": "unnamed" });
    expect(
      await floor({ commandsOverride: cmds, baselinePath: join(root, "in-tree", "u.json"), runId: "run-unattr" }),
    ).toMatchSnapshot();
  });

  it("discovery probe throws: no commands, no ecosystem", async () => {
    toggles.recipesThrow = true;
    const eco = resolveFloorEcosystem(cwd);
    trace.push(`ecosystem ${eco}`);
    expect(await floor({ timeoutMs: undefined })).toMatchSnapshot();
  });

  it("blank discovered commands are dropped; a blank ecosystem is none", async () => {
    toggles.recipePatch = { buildCommands: ["  ", OK], testCommands: ["", TEST_COVERAGE_OK], ecosystem: "  " };
    trace.push(`commands ${JSON.stringify(resolveFloorCommands(cwd))} ecosystem ${resolveFloorEcosystem(cwd)}`);
    toggles.recipePatch = { buildCommands: [], testCommands: [], ecosystem: " node " };
    trace.push(`ecosystem trimmed ${JSON.stringify(resolveFloorEcosystem(cwd))}`);
    expect(trace.join("\n")).toMatchSnapshot();
  });

  it("build-only run never probes the ecosystem", async () => {
    expect(await floor({ commandsOverride: { build: [OK], test: [] } })).toMatchSnapshot();
  });

  it("coverage parser throws: recorded unmeasured, gate still passes", async () => {
    toggles.coverageThrow = true;
    writePkg({ test: "vitest run" });
    expect(await floor({ commandsOverride: { build: [], test: [TEST_COVERAGE_OK] } })).toMatchSnapshot();
  });
});

describe("verify-floor golden: one gate command", () => {
  it("build errorSet, test ids + formats + coverage, pre-aborted, aborted mid-run", async () => {
    const out: string[] = [];
    const show = (c: FloorCheck) => out.push(scrub(JSON.stringify({ ...c, elapsedMs: "N" }, killedExit)));
    show(
      await runFloorCommand(
        "build",
        node(
          "console.error('a.ts(1,1): error TS2304: x'); console.error('b.cs(2,2): error CS0246: y'); process.exit(1)",
        ),
        cwd,
        30_000,
      ),
    );
    show(
      await runFloorCommand(
        "test",
        node("console.log(' FAIL  s > t1'); console.log('All files | 50 |'); process.exit(1)"),
        cwd,
        30_000,
        "node",
      ),
    );
    show(await runFloorCommand("test", TEST_COVERAGE_OK, cwd, 30_000, "dotnet"));
    // A PASSING command whose output merely mentions a missing module is not "could not run".
    show(await runFloorCommand("build", node("console.log('note: Cannot find module x was handled')"), cwd, 30_000));
    const pre = new AbortController();
    pre.abort();
    show(await runFloorCommand("test", SLEEP, cwd, 30_000, undefined, pre.signal));
    const mid = new AbortController();
    setTimeout(() => mid.abort(), 300);
    show(await runFloorCommand("test", SLEEP, cwd, 30_000, undefined, mid.signal));
    expect(`${trace.join("\n")}\n--- checks ---\n${out.join("\n")}`).toMatchSnapshot();
  });
});

describe("verify-floor golden: git identity", () => {
  it("non-git dir, clean repo, dirty repo with a rename", () => {
    const out: string[] = [];
    out.push(scrub(JSON.stringify(readGitIdentity(cwd))));
    writeFiles({ "a.txt": "a\n", "b.txt": "b\n" });
    initRepo();
    out.push(scrub(JSON.stringify(readGitIdentity(cwd))));
    git("mv", "a.txt", "renamed.txt");
    writeFiles({ "b.txt": "b changed\n", "new file.txt": "n\n" });
    out.push(scrub(JSON.stringify(readGitIdentity(cwd))));
    expect(
      `${trace.map((l) => l.replace(/: <stderr>.*/, ": <stderr>")).join("\n")}\n--- ids ---\n${out.join("\n")}`,
    ).toMatchSnapshot();
  });
});

describe("verify-floor golden: baseline cost read", () => {
  it("in-tree record states and the witness preference", async () => {
    const out: string[] = [];
    const p = join(root, "cost.json");
    const write = (v: unknown) => writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v), "utf8");
    out.push(`missing ${await readBaselineVerifyCostMs(p)}`);
    write("{not json");
    out.push(`bad json ${await readBaselineVerifyCostMs(p)}`);
    write({ version: VERIFY_BASELINE_VERSION + 1, runId: "r1", elapsedMs: 5 });
    out.push(`wrong version ${await readBaselineVerifyCostMs(p, "r1")}`);
    write({ version: VERIFY_BASELINE_VERSION, runId: "other", elapsedMs: 5 });
    out.push(`wrong run ${await readBaselineVerifyCostMs(p, "r1")}`);
    write({ version: VERIFY_BASELINE_VERSION, runId: "r1", elapsedMs: 0 });
    out.push(`zero ${await readBaselineVerifyCostMs(p, "r1")}`);
    write({ version: VERIFY_BASELINE_VERSION, runId: "r1", elapsedMs: 1234 });
    out.push(`in-tree ${await readBaselineVerifyCostMs(p, "r1")}`);
    out.push(`no run id ${await readBaselineVerifyCostMs(p)}`);
    write("null");
    out.push(`null record ${await readBaselineVerifyCostMs(p)}`);
    const witnessDir = join(root, "witness-home");
    mkdirSync(witnessDir, { recursive: true });
    writeFileSync(
      join(witnessDir, "r1.json"),
      JSON.stringify({ version: VERIFY_BASELINE_VERSION, runId: "r1", elapsedMs: 777 }),
      "utf8",
    );
    out.push(`witness ${await readBaselineVerifyCostMs(p, "r1")}`);
    writeFileSync(join(witnessDir, "r1.json"), "{broken", "utf8");
    write({ version: VERIFY_BASELINE_VERSION, runId: "r1", elapsedMs: 99 });
    out.push(`broken witness ${await readBaselineVerifyCostMs(p, "r1")}`);
    mkdirSync(join(root, "a-dir"));
    out.push(`directory ${await readBaselineVerifyCostMs(join(root, "a-dir"))}`);
    expect(`${trace.join("\n")}\n--- values ---\n${out.join("\n")}`).toMatchSnapshot();
  });
});

describe("verify-floor golden: pure helpers", () => {
  it("env gates, style gates, discovery, coverage fold, verdict folding", () => {
    const out: string[] = [];
    const gates = () =>
      `enabled=${isFloorEnabled()} forced=${isFloorEnabled(true)} tests=${areFloorTestsEnabled()} style=${areStyleGatesBlocking()} timeout=${getFloorTimeoutMs()}`;
    out.push(`unset ${gates()}`);
    for (const v of ["0", "false", "FALSE", "1", "true", "TRUE", "", "abc", "250", "-5"]) {
      process.env.MUONROI_SPRINT_VERIFY_FLOOR = v;
      process.env.MUONROI_SPRINT_FLOOR_TESTS = v;
      process.env.MUONROI_SPRINT_FLOOR_STYLE_GATES = v;
      process.env.MUONROI_SPRINT_FLOOR_TIMEOUT_MS = v;
      out.push(`${JSON.stringify(v)} ${gates()}`);
    }
    for (const k of [
      "MUONROI_SPRINT_VERIFY_FLOOR",
      "MUONROI_SPRINT_FLOOR_TESTS",
      "MUONROI_SPRINT_FLOOR_STYLE_GATES",
      "MUONROI_SPRINT_FLOOR_TIMEOUT_MS",
    ]) {
      delete process.env[k];
    }
    for (const c of [
      "bun run lint",
      "npm run check",
      " yarn lint ",
      "bun run test",
      "pytest -q",
      "lint-staged",
      "x check",
    ]) {
      out.push(`style ${JSON.stringify(c)} ${isStyleGate(c)}`);
    }
    out.push(`discover empty ${JSON.stringify(resolveFloorCommands(cwd))} eco=${resolveFloorEcosystem(cwd)}`);
    writePkg({ build: "tsc", typecheck: "tsc --noEmit", test: "vitest run", lint: "biome check", check: "tsc -b" });
    out.push(`discover pkg ${JSON.stringify(resolveFloorCommands(cwd))} eco=${resolveFloorEcosystem(cwd)}`);
    process.env.MUONROI_SPRINT_FLOOR_STYLE_GATES = "1";
    out.push(`discover pkg style ${JSON.stringify(resolveFloorCommands(cwd))}`);
    delete process.env.MUONROI_SPRINT_FLOOR_STYLE_GATES;
    const base = {
      kind: "test" as const,
      command: "t",
      exitCode: 0,
      ok: true,
      timedOut: false,
      outputTail: "",
      elapsedMs: 1,
    };
    out.push(`fold none ${foldMeasuredCoverage([base])}`);
    out.push(
      `fold ${foldMeasuredCoverage([
        { ...base, coverage: 0.2 },
        { ...base, coverage: null },
        { ...base, coverage: Number.NaN },
        { ...base, coverage: 0.6 },
      ])}`,
    );
    out.push(`fold zeros ${foldMeasuredCoverage([{ ...base, coverage: 0 }])}`);
    for (const verdict of ["pass", "fail", "unavailable"] as const) {
      for (const current of ["PASS", "FAIL", "ERROR", "UNKNOWN"] as const) {
        const r = applyVerifyFloor(current, {
          verdict,
          checks: [],
          commandsDiscovered: { build: [], test: [] },
          elapsedMs: 0,
          detail: `detail-${verdict}`,
          measuredCoverage: null,
        });
        out.push(`apply ${verdict} ${current} -> ${JSON.stringify(r)}`);
      }
    }
    expect(`${trace.join("\n")}\n--- values ---\n${out.join("\n")}`).toMatchSnapshot();
  });
});
