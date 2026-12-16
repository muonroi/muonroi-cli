/**
 * src/utils/crash-log.ts
 *
 * Append a crash diagnostic synchronously through the shared application writer.
 *
 * Written from the process-level `uncaughtException` / `unhandledRejection`
 * handlers, from the freeze diagnostics, and from the stderr-mirror failure
 * sink — i.e. the paths where every richer channel (the TUI, the logger, the
 * console) is either gone or unsafe to touch.
 *
 * WHY IT LIVES HERE AND NOT IN `src/index.ts`
 * `src/index.ts` calls `program.parse()` at module scope, so importing it runs
 * the whole CLI. That made this sink — one of the few that persists a raw
 * `err.stack` — impossible to cover with a test that reads the written bytes
 * back. `src/index.ts` re-exports `appendCrashLog` so existing importers
 * (`src/ui/app.tsx`, `src/ui/slash/export.ts`) are unaffected.
 */

import { appendDiagnostic } from "./logger.js";

export function appendCrashLog(label: string, msg: string): void {
  appendDiagnostic("error", "crash", msg, { label });
}
