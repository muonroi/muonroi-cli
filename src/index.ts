#!/usr/bin/env bun
// Install diagnostics before loading any CLI feature.
import "./utils/logging-bootstrap.js";

import { program } from "commander";
import { hydrateChatEnvFromKeychain } from "./chat/chat-keychain.js";
import { registerCredentialCommands } from "./cli/entry/commands-credentials.js";
import { registerProductCommands } from "./cli/entry/commands-product.js";
import { registerFeaturesCommand, registerSystemCommands } from "./cli/entry/commands-system.js";
import { registerToolingCommands } from "./cli/entry/commands-tooling.js";
import { registerUsageCommands } from "./cli/entry/commands-usage.js";
import { installEeRenderSink } from "./cli/entry/ee-render-sink.js";
import { installProcessGuards, setTuiActive } from "./cli/entry/process-guards.js";
import { registerRootCommand } from "./cli/entry/root-command.js";
import { appendCrashLog } from "./utils/crash-log.js";

// Hydrate chat secrets (no-op now: secrets live in the environment/env-store)
await hydrateChatEnvFromKeychain();

installProcessGuards();
installEeRenderSink();

// Re-exported so existing importers keep resolving them from here
// (src/ui/use-app-logic.tsx: setActiveEeYield, src/ui/slash/export.ts:
// appendCrashLog). appendCrashLog itself lives in src/utils/crash-log.ts so
// its sink can be tested — importing THIS file runs `program.parse()`.
export { setActiveEeYield } from "./cli/entry/ee-render-sink.js";
export { appendCrashLog, setTuiActive };

// Registration order is the order `--help` lists the commands in.
registerRootCommand(program);
registerSystemCommands(program);
registerCredentialCommands(program);
registerFeaturesCommand(program);
registerUsageCommands(program);
// mcp-driver anchors its child TUI entry to THIS file.
registerToolingCommands(program, import.meta.url);
registerProductCommands(program);

program.parse();
