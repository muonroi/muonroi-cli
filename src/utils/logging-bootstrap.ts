// First executable import. Install before evaluating modules with startup side effects.

import { program } from "commander";
import { appendCrashLog } from "./crash-log.js";
import { installLoggingHost } from "./logging-host.js";
import { redactor } from "./redactor.js";
import { installStderrMirror, setStderrMirrorFailureSink } from "./stderr-mirror.js";

redactor.installGlobalPatches();
installLoggingHost(program);
setStderrMirrorFailureSink((message) => appendCrashLog("STDERR_MIRROR", message));
installStderrMirror("headless");
