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
import type { ProviderId } from "./providers/types.js";
import { appendCrashLog } from "./utils/crash-log.js";

// Hydrate chat secrets (no-op now: secrets live in the environment/env-store)
await hydrateChatEnvFromKeychain();

installProcessGuards();
installEeRenderSink();

// Moved to src/utils/crash-log.ts so the sink can be covered by a test that
// reads the written bytes back — importing THIS file runs `program.parse()`.
// Re-exported so existing importers (src/ui/app.tsx, src/ui/slash/export.ts)
// keep resolving it from here.
export { setActiveEeYield } from "./cli/entry/ee-render-sink.js";
export { appendCrashLog, setTuiActive };

registerRootCommand(program);

registerSystemCommands(program);

registerCredentialCommands(program);

registerFeaturesCommand(program);

registerUsageCommands(program);

registerToolingCommands(program, import.meta.url);

registerProductCommands(program);

program.parse();
