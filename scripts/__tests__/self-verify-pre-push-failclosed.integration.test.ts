/**
 * Round 9 — the refuter found that round 8's "could not diff → skip" was
 * itself a fail-open hole: a remote sha that exists on the remote but is
 * not yet fetched locally (the ORDINARY case — a stale remote-tracking
 * ref, a shallow clone, a first push of that branch) made
 * `git diff <remoteSha>...<localSha>` throw. The catch swallowed it,
 * contributed nothing, and a push that touched a watched dir landed with
 * self-verify silently skipped.
 *
 * These are real-git integration tests (temp repos + a bare remote), not
 * pure-function tests, because the bug is in the interaction between
 * `git cat-file -e`, a real `git fetch`, and a real `git diff` — exactly
 * the surface `self-verify-pre-push-baseref.test.ts`'s injected fakes
 * cannot exercise. The actual `bun run src/index.ts self-verify` call is
 * stubbed out (a fake `bun` placed first on PATH) so these tests run in
 * milliseconds and assert only whether self-verify WOULD have been
 * invoked, not what it would have found.
 *
 * Fixture cost: every git call is a process spawn, and on a loaded Windows
 * runner one spawn costs seconds, not the ~65 ms it costs idle (CI
 * windows-latest timed out the first case at 15 s on 1f225a40). Each case
 * used to build its own seed repo, bare remote and clone: 14-18 git spawns
 * before the hook even ran. The bare remote and the clone shapes the cases
 * need are now built ONCE per file (beforeAll), and each case works in a
 * private file copy of a clone (cpSync, no spawn), so a case spawns only the
 * commits it adds. Every case still runs the real hook against a real bare
 * remote whose branches its copy has never fetched.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The REAL scenario planner — round 12 asserts against it directly (not a
// stub) to prove self-verify's own planning, not just that some `bun`
// process was invoked, actually sees a non-tip watched change.
import { collectChangedFiles, planScenarios } from "../../src/self-qa/scenario-planner.js";

const SCRIPT_PATH = join(__dirname, "..", "self-verify-pre-push.cjs");
const IS_WIN = process.platform === "win32";

// Budgets, from this file run alone on Windows (20 logical CPUs), max over every run per load:
//   load                                     per case   beforeAll   afterEach   afterAll
//   idle                                       1.0 s       2.2 s       11 ms       45 ms
//   4 CPUs (affinity) + 3-worker vitest run   11.2 s       4.4 s         -           -
//   every logical CPU busy (20 busy loops)    68.2 s      73.8 s      35.5 s      64.0 s
// Before the shared fixture: 2.4 s per case idle, 12.4 s on 4 CPUs, 124 s saturated. Every git
// call and rmSync is synchronous, so vitest reports a timeout only after the call returned: a
// budget cannot cut a hang short (the hook bounds its own fetch at 20 s), it only decides when
// a slow pass counts as a failure. Each budget is ~1.8-2.4x the saturated max.
const CASE_BUDGET_MS = 120_000;
const SHARED_SETUP_BUDGET_MS = 180_000;
const CLEANUP_BUDGET_MS = 150_000;

let tmpRoot: string;

/**
 * Best-effort cleanup: a stray temp dir is not worth hiding the real assertion
 * failure behind an rm error, so this logs instead of throwing. In-process
 * rmSync, not a spawned `rm -rf` (another multi-second spawn under load).
 */
function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    console.warn(`[svpp-it] cleanup of ${dir} failed: ${(err as Error).message}`);
  }
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "svpp-it-"));
});

afterEach(() => {
  removeDir(tmpRoot);
}, CLEANUP_BUDGET_MS);

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} (cwd=${cwd}) failed:\n${r.stdout}\n${r.stderr}`);
  }
  return (r.stdout || "").trim();
}

function commit(cwd: string, file: string, content: string, message: string): string {
  const full = join(cwd, file);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  git(cwd, ["add", "."]);
  git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/**
 * The shared remote, built once per file. Branches on the bare remote:
 *   main, develop    — the base commit (base.txt)
 *   feature-ui       — base + src/ui/foo.ts (a watched-dir change)
 *   feature-docs     — base + README.md (touches nothing watched)
 * There is deliberately NO `feature` branch (the undiffable cases claim a
 * remote ref the fetch retry cannot recover) and the bare HEAD names a branch
 * that is never pushed, so a clone never gets a resolvable origin/HEAD (the
 * no-fallback cases need origin/develop, origin/HEAD and origin/master all
 * absent, whatever the machine's init.defaultBranch is).
 * Clone templates (single-branch clones of main, as the per-case setup made):
 *   cloneMain        — only origin/main tracked
 *   cloneWithDevelop — cloneMain + origin/develop fetched (the develop fallback)
 *   nonTipUi         — cloneMain + round 12's two local commits (see that describe)
 */
interface SharedRemote {
  cloneMain: string;
  cloneWithDevelop: string;
  featureUiSha: string;
  featureDocsSha: string;
  nonTipUi: { template: string; tipSha: string };
}

let shared: SharedRemote;
let sharedRoot: string;

beforeAll(() => {
  sharedRoot = mkdtempSync(join(tmpdir(), "svpp-shared-"));
  // An empty template dir: no repo here gets sample hooks (14 of a default clone's 27 files);
  // every case copies and deletes a clone file by file, and afterAll deletes all of it.
  const emptyTemplate = join(sharedRoot, "empty-template");
  mkdirSync(emptyTemplate);
  const noTemplate = `--template=${emptyTemplate}`;

  const seed = join(sharedRoot, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, ["init", "--quiet", noTemplate]);
  const baseSha = commit(seed, "base.txt", "v1\n", "base");
  git(seed, ["checkout", "--quiet", "-b", "feature-ui"]);
  const featureUiSha = commit(seed, "src/ui/foo.ts", "export const foo = 1;\n", "add foo (feature-ui, remote-only)");
  git(seed, ["checkout", "--quiet", "-b", "feature-docs", baseSha]);
  const featureDocsSha = commit(seed, "README.md", "remote-only docs change\n", "docs (feature-docs, remote-only)");

  const bare = join(sharedRoot, "remote.git");
  git(sharedRoot, ["init", "--quiet", "--bare", noTemplate, "--initial-branch=never-pushed", bare]);
  git(seed, [
    "push",
    "--quiet",
    bare,
    `${baseSha}:refs/heads/main`,
    `${baseSha}:refs/heads/develop`,
    `${featureUiSha}:refs/heads/feature-ui`,
    `${featureDocsSha}:refs/heads/feature-docs`,
  ]);

  const cloneMain = join(sharedRoot, "clone-main");
  git(sharedRoot, [
    "clone",
    "--quiet",
    "--no-local",
    noTemplate,
    "--branch",
    "main",
    "--single-branch",
    bare,
    cloneMain,
  ]);
  // A single-branch clone of "main" does not create an origin/develop
  // remote-tracking ref; fetch it explicitly so the develop fallback
  // candidate can resolve, exactly as it would on a normal (non
  // single-branch) clone.
  const cloneWithDevelop = join(sharedRoot, "clone-with-develop");
  cpSync(cloneMain, cloneWithDevelop, { recursive: true });
  git(cloneWithDevelop, ["fetch", "--quiet", "origin", "+refs/heads/develop:refs/remotes/origin/develop"]);

  // Round 12's repo (see buildNonTipUiChangeRepo): the UI change sits under a docs-only tip.
  const nonTipUiTemplate = join(sharedRoot, "clone-non-tip-ui");
  cpSync(cloneMain, nonTipUiTemplate, { recursive: true });
  git(nonTipUiTemplate, ["checkout", "--quiet", "-b", "feature-local"]);
  commit(
    nonTipUiTemplate,
    "src/ui/Foo.tsx",
    '<Semantic id="model-picker" role="button">\n  <button>Open model picker</button>\n</Semantic>\n',
    "non-tip: add a real plannable UI surface",
  );
  const nonTipUiTipSha = commit(
    nonTipUiTemplate,
    "README.md",
    "docs only, sits on top of the ui commit\n",
    "tip: docs only",
  );

  shared = {
    cloneMain,
    cloneWithDevelop,
    featureUiSha,
    featureDocsSha,
    nonTipUi: { template: nonTipUiTemplate, tipSha: nonTipUiTipSha },
  };
}, SHARED_SETUP_BUDGET_MS);

afterAll(() => {
  removeDir(sharedRoot);
}, CLEANUP_BUDGET_MS);

/** A private working copy of a template clone for one case: a file copy, so no git spawn and no shared state between cases. */
function workCopy(template: string): string {
  const work = join(tmpRoot, "work");
  cpSync(template, work, { recursive: true });
  return work;
}

/** A fake `bun` on PATH so `bun run src/index.ts self-verify ...` never actually runs — it just proves whether it WAS invoked. */
function makeStubBun(exitCode: number): string {
  const binDir = mkdtempSync(join(tmpdir(), "svpp-bin-"));
  writeStubBun(binDir, exitCode);
  return binDir;
}

/** The stub `bun` itself: a `.cmd` on Windows (the script runs bun with shell:true there), a `#!/bin/sh` script elsewhere. */
function writeStubBun(binDir: string, exitCode: number): void {
  if (IS_WIN) {
    writeFileSync(join(binDir, "bun.cmd"), `@echo STUB_SELF_VERIFY_INVOKED\r\n@exit /b ${exitCode}\r\n`);
    return;
  }
  const bunPath = join(binDir, "bun");
  writeFileSync(bunPath, `#!/bin/sh\necho STUB_SELF_VERIFY_INVOKED\nexit ${exitCode}\n`);
  chmodSync(bunPath, 0o755);
}

function runScript(cwd: string, stdin: string, stubBinDir: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  delete env.SELF_VERIFY_PRE_PUSH;
  delete env.PRE_PUSH_REMOTE;
  // Windows spells the key `Path` and separates entries with `;` (path.delimiter), POSIX uses `PATH` and `:`.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${stubBinDir}${delimiter}${env[pathKey] || ""}`;
  return spawnSync(process.execPath, [SCRIPT_PATH], { cwd, input: stdin, encoding: "utf8", env });
}

/**
 * A bin dir containing BOTH a stub `bun` (proves self-verify invocation
 * without running it) AND a `git` wrapper that sleeps forever on `fetch`
 * (any other subcommand passes through to the real git binary unmodified).
 * Used to prove round 10's fetch timeout: without it, a hanging `git
 * fetch` would hang the whole pre-push hook (and therefore `git push`)
 * indefinitely.
 */
function makeHangingFetchShim(bunExitCode: number, fetchSleepMs: number): string {
  if (IS_WIN) throw new Error("the hanging-fetch shim is a POSIX sh wrapper; skip these tests on Windows");
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const binDir = mkdtempSync(join(tmpdir(), "svpp-shim-"));

  const bunPath = join(binDir, "bun");
  writeFileSync(bunPath, `#!/bin/sh\necho STUB_SELF_VERIFY_INVOKED\nexit ${bunExitCode}\n`);
  chmodSync(bunPath, 0o755);

  const gitPath = join(binDir, "git");
  const fetchSleepSec = (fetchSleepMs / 1000).toFixed(2);
  writeFileSync(
    gitPath,
    `#!/bin/sh\nif [ "$1" = "fetch" ]; then\n  sleep ${fetchSleepSec}\n  exit 1\nfi\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(gitPath, 0o755);

  return binDir;
}

describe("self-verify-pre-push.cjs — round 9 fail-closed integration", { timeout: CASE_BUDGET_MS }, () => {
  it("a remote sha that exists on the remote but is unfetched locally is fetched once, diffed, and self-verify runs when it touches a watched dir", () => {
    const remoteSha = shared.featureUiSha;
    const work = workCopy(shared.cloneMain);

    // Sanity: work must NOT already have the feature commit — that is the
    // whole point of this test (an unfetched remote sha).
    const preCheck = spawnSync("git", ["cat-file", "-e", `${remoteSha}^{commit}`], { cwd: work });
    expect(preCheck.status).not.toBe(0);

    git(work, ["checkout", "-b", "feature-local"]);
    const localSha = commit(work, "src/ui/bar.ts", "export const bar = 1;\n", "add bar (local, unpushed)");

    const stubBin = makeStubBun(0);
    const stdin = `refs/heads/feature-local ${localSha} refs/heads/feature-ui ${remoteSha}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    expect(result.stderr).toContain("watched surface changed");
    expect(result.stderr).toContain("self-verify PASSED");
  });

  it("a remote sha that is genuinely unresolvable (even after the fetch retry) fails CLOSED using the develop merge-base, instead of skipping", () => {
    const work = workCopy(shared.cloneWithDevelop);

    git(work, ["checkout", "-b", "local-branch"]);
    const localSha = commit(work, "README.md", "no watched-dir change here\n", "docs only");

    const bogusRemoteSha = "f".repeat(40); // syntactically valid, present nowhere — fetch-of-a-real-ref cannot recover it
    const stubBin = makeStubBun(0);
    const stdin = `refs/heads/local-branch ${localSha} refs/heads/feature ${bogusRemoteSha}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    // The undiffable bogus sha is named in the diagnostic (why we could not
    // trust a clean diff), but the run itself must proceed via fail-closed,
    // never silently read as "no changes".
    expect(result.stderr).toContain(bogusRemoteSha);
    expect(result.stderr).toMatch(/fail(ing)? closed/i);
    expect(result.stderr).not.toContain("no UI/harness/self-qa changes detected");
  });

  it("regression guard: a real, diffable remote sha that touches nothing does NOT invoke self-verify (no new false positive)", () => {
    const remoteSha = shared.featureDocsSha;
    const work = workCopy(shared.cloneMain);
    git(work, ["checkout", "-b", "feature-local"]);
    const localSha = commit(work, "README2.md", "local-only docs change\n", "more docs (local, unpushed)");

    const stubBin = makeStubBun(0);
    const stdin = `refs/heads/feature-local ${localSha} refs/heads/feature-docs ${remoteSha}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("STUB_SELF_VERIFY_INVOKED");
    expect(result.stderr).toContain("no UI/harness/self-qa changes detected");
  });

  it("empty stdin (manual invocation) falls back to diffing HEAD against the develop fallback base, instead of skipping unconditionally", () => {
    const work = workCopy(shared.cloneWithDevelop);
    // A watched-dir change sitting only in the local checkout, never pushed.
    commit(work, "src/ui/local-only.ts", "export const x = 1;\n", "local watched change, no stdin will describe it");

    const stubBin = makeStubBun(0);
    const result = runScript(work, "", stubBin); // no pre-push stdin at all

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    expect(result.stderr).toContain("manual invocation");
    expect(result.stderr).toContain("watched surface changed");
  });
});

describe("self-verify-pre-push.cjs — round 10: a hanging git fetch cannot hang the push", () => {
  // The shim is a POSIX `#!/bin/sh` wrapper around git (`sleep`, `which`); it cannot run on Windows.
  it.skipIf(IS_WIN)(
    "a git fetch that sleeps far longer than the configured timeout is killed, and the hook still returns quickly and fails closed",
    () => {
      // The template was cloned and fetched with the REAL git (beforeAll) before the hanging shim is on PATH.
      const work = workCopy(shared.cloneWithDevelop);

      git(work, ["checkout", "-b", "local-branch"]);
      const localSha = commit(work, "README.md", "no watched-dir change here\n", "docs only");
      // Any remote sha not already present locally forces the ensureDiffable
      // retry path — this one is real-looking but irrelevant; what matters
      // is that the shim's `git fetch` never returns in time on its own.
      const remoteSha = "a".repeat(40);

      const timeoutMs = 1000;
      const fetchSleepMs = 5000; // >> timeoutMs — proves the kill, not a lucky race
      const shimBin = makeHangingFetchShim(0, fetchSleepMs);
      const stdin = `refs/heads/local-branch ${localSha} refs/heads/feature ${remoteSha}\n`;

      const startedAt = Date.now();
      const result = runScript(work, stdin, shimBin, { SELF_VERIFY_PRE_PUSH_FETCH_TIMEOUT_MS: String(timeoutMs) });
      const elapsedMs = Date.now() - startedAt;

      // Generous margin over the configured timeout for process-spawn/kill
      // overhead, but nowhere near the shim's 5s sleep — this is the
      // measurement that proves the timeout actually bounds the hang.
      expect(elapsedMs).toBeLessThan(4000);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
      expect(result.stderr).toContain("fetching refs/heads/feature from origin to diff against it (timeout 1s)");
      expect(result.stderr).toMatch(/fail(ing)? closed/i);
    },
    10000,
  );
});

/** Same as makeStubBun, but also echoes the exact args it received (as `STUB_ARGS:<args>`), so a test can assert whether `--since` was passed. */
function makeStubBunEchoingArgs(exitCode: number): string {
  const binDir = mkdtempSync(join(tmpdir(), "svpp-bin-"));
  if (IS_WIN) {
    // `.cmd` on Windows: the script runs bun with shell:true there, and `%*` is cmd's "all args".
    writeFileSync(
      join(binDir, "bun.cmd"),
      `@echo STUB_SELF_VERIFY_INVOKED\r\n@echo STUB_ARGS:%*\r\n@exit /b ${exitCode}\r\n`,
    );
    return binDir;
  }
  const bunPath = join(binDir, "bun");
  writeFileSync(bunPath, `#!/bin/sh\necho STUB_SELF_VERIFY_INVOKED\necho STUB_ARGS:"$@"\nexit ${exitCode}\n`);
  chmodSync(bunPath, 0o755);
  return binDir;
}

describe("self-verify-pre-push.cjs — round 11: the empty-tree fallback was dead, and undiffable+no-fallback used to skip", {
  timeout: CASE_BUDGET_MS,
}, () => {
  it("a brand-new branch with no develop/HEAD/master fetched anywhere still runs self-verify via the (now working) empty-tree diff, because it contains a watched file", () => {
    // ONLY main is ever fetched — and the bare HEAD names a never-pushed
    // branch — so none of origin/develop, origin/HEAD, origin/master can
    // ever resolve locally.
    const work = workCopy(shared.cloneMain);

    // Sanity: confirm none of the fallback candidates exist locally —
    // otherwise this test would pass for the wrong reason.
    for (const ref of ["origin/develop", "origin/HEAD", "origin/master"]) {
      const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: work });
      expect(check.status).not.toBe(0);
    }

    git(work, ["checkout", "-b", "feature-local"]);
    const localSha = commit(work, "src/ui/brand-new.ts", "export const x = 1;\n", "brand-new branch, watched file");

    const stubBin = makeStubBun(0);
    // A brand-new remote branch: remote sha is all-zero.
    const stdin = `refs/heads/feature-local ${localSha} refs/heads/feature-local ${"0".repeat(40)}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    expect(result.stderr).toContain("diffing against the empty tree instead of skipping blind");
    expect(result.stderr).toContain("watched surface changed");
  });

  it("every pushed ref's diff is undiffable AND no fallback base resolves either — self-verify still runs, failing closed with a REAL --since (round 12: never omitted)", () => {
    // Same as above: only main, so the develop/HEAD/master fallback is a
    // dead end too — this is what forces the checkEverythingBase tier.
    const work = workCopy(shared.cloneMain);

    git(work, ["checkout", "-b", "local-branch"]);
    const localSha = commit(work, "README.md", "docs only, irrelevant to the outcome\n", "docs");
    const emptyTreeSha = git(work, ["hash-object", "-t", "tree", "/dev/null"]);

    // A remote sha that is genuinely unresolvable (garbage, present nowhere,
    // and the ref it claims to belong to does not exist on the remote
    // either, so the fetch retry cannot recover it) — this ref's diff is
    // undiffable, and there is no fallback base to fail closed against.
    const bogusRemoteSha = "f".repeat(40);
    const stubBin = makeStubBunEchoingArgs(0);
    const stdin = `refs/heads/local-branch ${localSha} refs/heads/feature ${bogusRemoteSha}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    expect(result.stderr).toMatch(/fail(ing)? closed/i);
    expect(result.stderr).not.toContain("no UI/harness/self-qa changes detected");
    // Round 11 would have omitted --since here (base:null) — but self-verify's
    // own CLI defaults an omitted --since to HEAD~1, not "everything", which
    // was the round-12 bug. The precise proof this is fixed: self-verify ran
    // WITH a real --since (the empty tree — a genuine "diff since the start"
    // value), never with --since omitted.
    expect(result.stdout).toContain(`STUB_ARGS:run src/index.ts self-verify --since ${emptyTreeSha} --max 4 --no-emit`);
  });
});

describe("self-verify-pre-push.cjs — round 12: self-verify's own planner must actually see a non-tip watched change", {
  timeout: CASE_BUDGET_MS,
}, () => {
  /**
   * Builds a repo where the ui change that matters is NOT the tip commit:
   *   commit1 (root): base.txt
   *   commit2:         src/ui/Foo.tsx — a real, plannable Semantic surface
   *                    ("model-picker"/"button" is a registered SURFACE_OPENERS
   *                    key, so scenario-planner.ts builds an actual driven
   *                    scenario for it, not just a smoke-boot fallback)
   *   commit3 (tip):   README.md — docs only
   * self-verify's own `--since` default (HEAD~1) would diff ONLY commit3
   * against commit2, seeing nothing but the docs change — round 11's
   * "omit --since" fallback is exactly as blind, since HEAD~1 is what
   * self-verify's CLI defaults an omitted --since to.
   */
  function buildNonTipUiChangeRepo(): { work: string; tipSha: string } {
    // Committed once in beforeAll (shared.nonTipUi) on top of a single-branch
    // clone of main — no develop/HEAD/master fallback exists, forcing both the
    // empty-tree (no-candidate) and checkEverythingBase (undiffable,
    // no-fallback) tiers to do the real work in these tests.
    return { work: workCopy(shared.nonTipUi.template), tipSha: shared.nonTipUi.tipSha };
  }

  it("double-failure path (undiffable ref, no fallback): the resolved --since actually surfaces the non-tip UI file to the real planner", () => {
    const { work, tipSha } = buildNonTipUiChangeRepo();

    const bogusRemoteSha = "f".repeat(40);
    const stubBin = makeStubBunEchoingArgs(0);
    const stdin = `refs/heads/feature-local ${tipSha} refs/heads/feature ${bogusRemoteSha}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    const argsLine = result.stdout.split("\n").find((l) => l.startsWith("STUB_ARGS:"));
    expect(argsLine).toBeDefined();
    const sinceMatch = argsLine?.match(/--since (\S+)/);
    expect(sinceMatch).not.toBeNull();
    const sinceValue = sinceMatch?.[1] ?? "";

    // Prove it with the REAL planner, not a stub: this is exactly what
    // `bun run src/index.ts self-verify --since <sinceValue>` would compute.
    const changedFiles = collectChangedFiles({ cwd: work, baseRef: sinceValue });
    expect(changedFiles).toContain("src/ui/Foo.tsx");

    const scenarios = planScenarios({ cwd: work, baseRef: sinceValue, maxScenarios: 8 });
    expect(scenarios.some((s) => s.id === "button-model-picker")).toBe(true);
  });

  it("empty-tree (no-candidate-base) path: the resolved --since also surfaces the non-tip UI file to the real planner", () => {
    const { work, tipSha } = buildNonTipUiChangeRepo();

    const stubBin = makeStubBunEchoingArgs(0);
    // A brand-new remote branch: remote sha is all-zero, and (per
    // buildNonTipUiChangeRepo) no develop/HEAD/master exists either — this
    // is the "no candidate base at all" empty-tree path from round 10/11.
    const stdin = `refs/heads/feature-local ${tipSha} refs/heads/feature-local ${"0".repeat(40)}\n`;
    const result = runScript(work, stdin, stubBin);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STUB_SELF_VERIFY_INVOKED");
    const argsLine = result.stdout.split("\n").find((l) => l.startsWith("STUB_ARGS:"));
    expect(argsLine).toBeDefined();
    const sinceMatch = argsLine?.match(/--since (\S+)/);
    expect(sinceMatch).not.toBeNull();
    const sinceValue = sinceMatch?.[1] ?? "";

    const changedFiles = collectChangedFiles({ cwd: work, baseRef: sinceValue });
    expect(changedFiles).toContain("src/ui/Foo.tsx");

    const scenarios = planScenarios({ cwd: work, baseRef: sinceValue, maxScenarios: 8 });
    expect(scenarios.some((s) => s.id === "button-model-picker")).toBe(true);
  });
});
