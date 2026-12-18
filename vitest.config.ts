import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { resolveTestWorkers } from "./vitest.workers";

const PKG_ROOT = resolve("packages/agent-harness-core/src");
const OPENTUI_PKG_ROOT = resolve("packages/agent-harness-opentui/src");

export default defineConfig({
  resolve: {
    alias: [
      {
        // @muonroi/agent-harness-core/transports/sidechannel → packages/agent-harness-core/src/transports/sidechannel.ts
        find: /^@muonroi\/agent-harness-core\/(.+)$/,
        replacement: `${PKG_ROOT}/$1.ts`,
      },
      {
        // @muonroi/agent-harness-core (bare) → packages/agent-harness-core/src/index.ts
        find: "@muonroi/agent-harness-core",
        replacement: resolve("packages/agent-harness-core/src/index.ts"),
      },
      {
        // @muonroi/agent-harness-opentui (bare) → packages/agent-harness-opentui/src/index.ts
        find: "@muonroi/agent-harness-opentui",
        replacement: `${OPENTUI_PKG_ROOT}/index.ts`,
      },
    ],
  },
  // zod v4 ships ESM-only; vitest's SSR transform fails to resolve the named
  // `z` export at module-eval time when an importer (e.g. catalog-client) is
  // itself transformed. Pre-bundle zod so the export is concrete. Without this,
  // every suite that transitively imports catalog-client fails with
  // "undefined is not an object (evaluating 'z.object')".
  optimizeDeps: { include: ["zod"] },
  ssr: { noExternal: ["zod"] },
  test: {
    globalSetup: ["tests/fixtures/temp-root.ts", "tests/fixtures/catalog-server.ts"],
    // Files run in parallel (was fully serial since 0aadc701, "for CI stability",
    // with no named culprit). Measured: ~1150-1200 s serial → 296-330 s at 8
    // workers, green. See vitest.workers.ts for the cap; MUONROI_TEST_WORKERS=1
    // restores serial runs for debugging.
    // Coverage is opt-in (`bun run test:coverage`): P1 measures each god-object file before
    // splitting it, since "all tests pass" only proves a move safe for covered code.
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/**/__tests__/**", "src/__test-stubs__/**"],
      reporter: ["text-summary", "json-summary", "json"],
      reportsDirectory: "coverage",
    },
    fileParallelism: true,
    maxWorkers: resolveTestWorkers("MUONROI_TEST_WORKERS", 8),
    include: ["**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}", "tests/perf/**/*.bench.ts"],
    exclude: [
      "dist/**",
      "**/dist/**",
      "node_modules/**",
      "**/node_modules/**",
      "tmp/**",
      // Generated investigation/QA fixtures use their own runners and are not
      // project unit suites (some deliberately import node:test instead).
      ".scratch/**",
      ".quick-codex-flow/**",
      ".claude/**",
      ".cursor/**",
      // Angular tests require jsdom + zone.js + TestBed.initTestEnvironment().
      // Run via: bunx vitest -c packages/agent-harness-angular/vitest.config.ts run
      // or:      bun run test:harness-angular
      "packages/agent-harness-angular/**",
      // Angular E2E tests — require zone.js setup
      "tests/harness-angular/**",
      // React adapter tests require happy-dom environment.
      // Run via: bunx vitest -c packages/agent-harness-react/vitest.config.ts run
      // or:      bun run test:harness-react (from root)
      "packages/agent-harness-react/**",
      // React E2E tests — require happy-dom / WS transport setup
      "tests/harness-react/**",
      // OpenTUI E2E specs require the dedicated harness config (longer timeouts,
      // capped workers). Run via: bunx vitest -c vitest.harness.config.ts run tests/harness/
      "tests/harness/**",
      // export-transcripts.test.ts is bun-native: `getDatabase()` selects its
      // SQLite driver from `typeof Bun` (src/storage/db.ts:43), so only a Bun
      // runtime exercises `BunSqliteDatabase` — the adapter the product ships on.
      // A vitest worker is Node (`typeof Bun === "undefined"`) and would silently
      // test `BetterSqlite3Database` instead. Run with: `bun run test:bun`
      // (also runs in CI, ci-matrix.yml).
      "src/ee/__tests__/export-transcripts.test.ts",
      // transcript-fts.test.ts requires bun:sqlite (better-sqlite3 native build unavailable under vitest/node).
      // Run with: `bun run test:bun`.
      "src/storage/__tests__/transcript-fts.test.ts",
    ],
    setupFiles: ["src/__test-stubs__/vitest-setup.ts"],
    testTimeout: 30_000,
    env: {
      // Suppress the agent-harness shim deprecation warning for in-repo runs.
      MUONROI_INTERNAL_SHIM_OK: "1",
      // Hermetic EE: without this, any test that runs a turn reads the developer's real
      // ~/.experience/config.json and calls the hosted brain with a 10s remote timeout, so the
      // suite passes or fails with experience.muonroi.com's uptime (2026-11-11: /health timed
      // out and orchestrator-role-guidance.test.ts hit its 30s limit on unchanged code). A
      // refused local port fails at once (100ms local timeout). Tests that exercise base-URL
      // resolution set or delete this themselves (e.g. src/ui/slash/__tests__/ee-config.test.ts).
      MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
    },
  },
});
