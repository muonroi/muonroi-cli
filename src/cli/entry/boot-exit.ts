/**
 * Fail-fast boot preconditions of the CLI: a precondition that cannot hold (unreadable council answers,
 * a working directory that cannot be entered, a boot step that threw, no API key for a headless run)
 * prints one console line — plus, for a thrown boot step, the full stack to the crash log — and exits 1.
 */
import { readFileSync } from "node:fs";
import { type CouncilAnswersFile, parseCouncilAnswersFile } from "../../headless/council-answers";
import { appendCrashLog } from "../../utils/crash-log.js";

export function loadCouncilAnswersOrExit(filePath: string): CouncilAnswersFile {
  try {
    const raw = readFileSync(filePath, "utf8");
    return parseCouncilAnswersFile(raw);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cannot load --council-answers file "${filePath}": ${msg}`);
    process.exit(1);
  }
}

export function changeDirectoryOrExit(directory: string | undefined) {
  if (!directory) {
    return;
  }

  try {
    process.chdir(directory);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cannot change to directory ${directory}: ${msg}`);
    process.exit(1);
  }
}

export function exitBootError(error: unknown): never {
  // The console gets one line; the crash log keeps the full stack, which the boot wraps took away from
  // the unhandledRejection handler (any Agent-constructor failure: SQLite, openSession, MCP setup).
  appendCrashLog("BOOT", error instanceof Error ? (error.stack ?? error.message) : String(error));
  console.error(`[muonroi-cli] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

export function requireApiKey(apiKey: string | undefined): string {
  if (!apiKey) {
    console.error(
      "Error: API key required. Set MUONROI_API_KEY env var, use --api-key, or save to ~/.muonroi-cli/user-settings.json",
    );
    process.exit(1);
  }

  return apiKey;
}
