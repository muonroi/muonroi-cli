import * as fs from "fs";
import * as path from "path";
import type { VerifyRecipe } from "../types/index";
import { mergeSandboxSettings, type SandboxSettings } from "../utils/settings";
import { detectRecipeComponents, type RecipeComponent, recipeFromComponents } from "./recipe-detection.js";
import { mergeStoredVerifyRecipe } from "./recipe-merge.js";
import {
  dedupe,
  detectPackageManager,
  detectPackageManagerFor,
  normalizeVerifyAppKind,
  parseHostPort,
  readPackageJson,
} from "./recipe-workspace.js";

export { extractCoverageFromOutput } from "./coverage-parsers.js";
export {
  defaultShellInit,
  getNodeWebBootstrapCommands,
  getNodeWebShellInitCommands,
  inferBootstrapFromEcosystem,
} from "./recipe-bootstrap.js";
export { detectPackageManager, detectPackageManagerFor, normalizeVerifyAppKind } from "./recipe-workspace.js";

export type VerifyAppKind =
  | "nextjs"
  | "vite"
  | "astro"
  | "sveltekit"
  | "remix"
  | "cra"
  | "node"
  | "django"
  | "python"
  | "go"
  | "rust"
  | "maven"
  | "gradle"
  | "dotnet"
  | "make"
  | "unknown";

export interface VerifyProjectProfile {
  appKind: VerifyAppKind;
  appLabel: string;
  packageManager: string | null;
  /**
   * The ecosystem of EVERY stack found on disk, deduped, primary first.
   *
   * `recipe.ecosystem` is a single string and names only the primary stack, so on
   * a polyglot repo it is a half-truth: qa-platform reports `node` while half its
   * gates are pytest under `backend/`. This list is the honest answer, always
   * from the disk probe rather than from the recipe (a model-written recipe
   * cannot talk it down), and the verify sub-agent is told about it.
   */
  componentEcosystems: string[];
  availableScripts: string[];
  hasNodeModules: boolean;
  sandboxSettings: SandboxSettings;
  recipe: VerifyRecipe;
}

export function normalizeVerifyRecipe(value: unknown): VerifyRecipe | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const asStrings = (input: unknown): string[] =>
    Array.isArray(input)
      ? input.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim())
      : [];
  const ecosystem = typeof raw.ecosystem === "string" ? raw.ecosystem.trim() : "";
  const appKind = typeof raw.appKind === "string" ? raw.appKind.trim() : "";
  const appLabel = typeof raw.appLabel === "string" ? raw.appLabel.trim() : "";
  const smokeKind =
    raw.smokeKind === "http" || raw.smokeKind === "cli" || raw.smokeKind === "none" ? raw.smokeKind : "none";
  if (!ecosystem || !appKind || !appLabel) return null;
  return {
    ecosystem,
    appKind,
    appLabel,
    shellInitCommands: asStrings(raw.shellInitCommands),
    bootstrapCommands: asStrings(raw.bootstrapCommands),
    installCommands: asStrings(raw.installCommands),
    buildCommands: asStrings(raw.buildCommands),
    testCommands: asStrings(raw.testCommands),
    startCommand: typeof raw.startCommand === "string" && raw.startCommand.trim() ? raw.startCommand.trim() : undefined,
    startPort: typeof raw.startPort === "string" && raw.startPort.trim() ? raw.startPort.trim() : undefined,
    smokeKind,
    smokeTarget: typeof raw.smokeTarget === "string" && raw.smokeTarget.trim() ? raw.smokeTarget.trim() : undefined,
    evidence: asStrings(raw.evidence),
    notes: asStrings(raw.notes),
    // The ONLY producer of this field in the whole pipeline, and it is a number
    // the MODEL chose to type into its recipe JSON — so it is stamped as an
    // assertion, not a measurement. `null` here means "the model said nothing",
    // which is NOT the same as zero; the distinction is enforced in
    // `src/product-loop/coverage-signal.ts`. The deterministic verify floor
    // overwrites both fields when it actually measures coverage.
    coverage: typeof raw.coverage === "number" ? raw.coverage : null,
    coverageSource: typeof raw.coverage === "number" ? "model-asserted" : null,
    // Same reasoning one field up, for the commands: everything in this object
    // came out of the MODEL's recipe JSON, so its test commands are an assertion.
    // `null` when it named none — that is the value the deterministic floor's own
    // disk-derived set is later UNIONED into (see
    // `src/product-loop/test-command-signal.ts`), which is what stops an empty
    // array from disarming the done-gate's engineering floor.
    testCommandsSource: asStrings(raw.testCommands).length > 0 ? "model-asserted" : null,
  };
}

/**
 * The package manager of the shallowest Node sub-package that declares a
 * lockfile, or null. Only consulted when the root declares none.
 */
function nearestSubPackageManager(cwd: string, components: RecipeComponent[]): string | null {
  for (const { dir } of components) {
    if (!dir) continue;
    const manager = detectPackageManagerFor(cwd, dir);
    if (manager) return manager;
  }
  return null;
}

export function inferVerifySmokeUrl(settings?: SandboxSettings): string | null {
  const ports = settings?.ports ?? [];
  if (ports.length !== 1) return null;
  const hostPort = parseHostPort(ports[0]);
  return hostPort ? `http://127.0.0.1:${hostPort}` : null;
}

export function inferVerifyProjectProfile(
  cwd: string,
  baseSettings: SandboxSettings = {},
  recipeOverride?: VerifyRecipe | null,
): VerifyProjectProfile {
  const pkg = readPackageJson(cwd);
  // Scanned ONCE and reused for the recipe, the package manager and the
  // ecosystem roster below — each of those used to probe the disk again.
  const components = detectRecipeComponents(cwd);
  // The ROOT lockfile first, then the nearest sub-package's. Root-only is why
  // qa-platform reported `packageManager: null` to the verify sub-agent while
  // `frontend/package-lock.json` sat one directory down.
  const packageManager = detectPackageManager(cwd) ?? nearestSubPackageManager(cwd, components);
  // An override is MERGED with the live disk derivation, never substituted for it.
  // This used to be `recipeOverride ?? recipeFromComponents(...)`, which made a
  // stored `.muonroi-cli/environment.json` authoritative forever (it is written
  // once, under `if (!manifest)` in `prepareVerifyRun`, and never refreshed): on
  // any project that had already run once, every recipe-detection improvement
  // reached no consumer that reads `profile.recipe`.
  //
  // The derivation is free to re-run here — `detectRecipeComponents(cwd)` above is
  // not gated on the override, so before this the composed recipe was computed and
  // then discarded. The per-field rule, and why the FILE is never rewritten, are
  // in `./recipe-merge.ts`.
  //
  // With no override this is `recipeFromComponents(...)` by identity, so the
  // no-manifest path — `resolveFloorCommands`, `shouldTrustDeterministicRecipe`,
  // CB-3 — is unchanged.
  const recipe = mergeStoredVerifyRecipe(recipeOverride, recipeFromComponents(cwd, components));
  const inferredDefaults: SandboxSettings =
    recipe.smokeKind === "http" && recipe.startPort ? { ports: [`${recipe.startPort}:${recipe.startPort}`] } : {};
  const sandboxSettings = mergeSandboxSettings(inferredDefaults, baseSettings);
  const smokeUrl = inferVerifySmokeUrl(sandboxSettings);

  const recipeWithRuntime: VerifyRecipe = {
    ...recipe,
    smokeTarget: recipe.smokeKind === "http" ? (smokeUrl ?? recipe.smokeTarget) : undefined,
  };

  if (!fs.existsSync(path.join(cwd, "node_modules")) && recipeWithRuntime.ecosystem === "node") {
    recipeWithRuntime.notes = dedupe([
      ...recipeWithRuntime.notes,
      "Host dependencies are not installed in node_modules. Verification may be limited unless a Shuru checkpoint already contains the needed runtime dependencies.",
    ]);
  }

  return {
    appKind: normalizeVerifyAppKind(recipeWithRuntime.appKind),
    appLabel: recipeWithRuntime.appLabel,
    packageManager,
    componentEcosystems: dedupe(components.map(({ recipe: component }) => component.ecosystem)),
    availableScripts: Object.keys(pkg?.scripts ?? {}),
    hasNodeModules: fs.existsSync(path.join(cwd, "node_modules")),
    sandboxSettings,
    recipe: recipeWithRuntime,
  };
}

/**
 * Decides whether a deterministically-inferred recipe is trustworthy enough to
 * hand to the sprint-1 verify gate INSTEAD of a null (which trips CB-3's
 * "Recovery options" halt). It is trusted ONLY when the profiler recognized the
 * ecosystem (`appKind !== "unknown"`) AND found at least one real test command —
 * i.e. there is something concrete to verify against.
 *
 * This is the exact boundary `Orchestrator.detectVerifyRecipe` applies to its
 * `inferVerifyProjectProfile(cwd)` fallback. Exported so the gate seam is
 * covered by one unit test over the REAL predicate rather than a copy that can
 * silently drift from production.
 */
export function shouldTrustDeterministicRecipe(recipe: Pick<VerifyRecipe, "appKind" | "testCommands">): boolean {
  return recipe.appKind !== "unknown" && recipe.testCommands.length > 0;
}
