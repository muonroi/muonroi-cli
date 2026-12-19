/**
 * src/product-loop/test-runner-evidence.ts
 *
 * The test trees a working tree has and the manifest that would declare their
 * runner — read by runSprint's CB-3 halt card and its end-of-sprint advice
 * (`deriveNextAction`). Moved verbatim out of sprint-runner.ts (phase 2 of its
 * split, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 */

import type { TestRunnerEvidence } from "./next-action.js";

/**
 * Manifests that could declare a Python test dependency, in the order a message
 * should name them: a project with a `pyproject.toml` declares there, and
 * `requirements.txt` is the fallback qa-platform actually uses.
 */
const PYTHON_DECLARATION_MANIFESTS = ["pyproject.toml", "requirements.txt", "setup.cfg", "Pipfile"] as const;

/**
 * Test trees this working tree actually has, and the manifest that would
 * declare their runner — the evidence `deriveNextAction` needs to say "declare
 * pytest in `backend/requirements.txt`" instead of "add a test command".
 *
 * Reuses `findPytestTargets` (src/verify/pytest-detect.ts), the same bounded
 * walk the verify recipe infers from, so the digest can never name a directory
 * the recipe does not also consider. A target whose directory holds none of
 * {@link PYTHON_DECLARATION_MANIFESTS} is dropped rather than paired with an
 * invented filename — naming a file that is not there is worse than staying
 * generic. Never throws: this feeds a message, and a message must not be able
 * to fail a sprint.
 */
export async function measureTestRunnerEvidence(cwd: string): Promise<TestRunnerEvidence[]> {
  try {
    const [{ findPytestTargets }, fs, nodePath] = await Promise.all([
      import("../verify/pytest-detect.js"),
      import("node:fs"),
      import("node:path"),
    ]);
    const out: TestRunnerEvidence[] = [];
    for (const target of findPytestTargets(cwd)) {
      const dirAbs = nodePath.join(cwd, target.dir);
      const manifest = PYTHON_DECLARATION_MANIFESTS.find((m) => fs.existsSync(nodePath.join(dirAbs, m)));
      if (!manifest) continue;
      out.push({
        dir: target.dir,
        marker: target.marker,
        manifest,
        runner: "pytest",
        declared: target.pytestDeclared,
      });
    }
    return out;
  } catch (err) {
    console.error(
      `[sprint-runner] could not measure test-runner evidence in ${cwd}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined },
    );
    return [];
  }
}
