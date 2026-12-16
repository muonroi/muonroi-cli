# CLI logging and tracing

The executable installs the logging host before loading feature modules. TUI,
headless, scheduled CLI invocations and detached workers share the daily file
`<MUONROI_CLI_HOME>/logs/application-YYYY-MM-DD.jsonl`. The default home is
`~/.muonroi-cli`. Relative home paths resolve against the launch directory before any
`--directory` switch. The date and timestamps are UTC.

## Follow a run in PowerShell

```powershell
$root = if ($env:MUONROI_CLI_HOME) { $env:MUONROI_CLI_HOME } else { Join-Path $HOME '.muonroi-cli' }
$day = [DateTime]::UtcNow.ToString('yyyy-MM-dd')
$file = Join-Path $root "logs/application-$day.jsonl"
Get-Content -LiteralPath $file -Tail 30 -Wait | ForEach-Object { $_ | ConvertFrom-Json } |
    Select-Object timestamp, level, namespace, message, sessionId, turnId
```

To investigate a completed run, take its `traceId` from a row and search the
active file and numbered parts. Include both UTC dates if it crossed midnight.

```powershell
$trace = (Get-Content -LiteralPath $file -Tail 1 | ConvertFrom-Json).traceId
Get-ChildItem (Join-Path $root 'logs') -Filter 'application-*.jsonl*' |
    Get-Content | ConvertFrom-Json | Where-Object traceId -eq $trace |
    Sort-Object timestamp | Select-Object timestamp, pid, operation, namespace, message, context
```

## Event contract

- Every record carries `timestamp`, `pid`, `traceId`, `level`, `namespace` and `message`.
  Structured details live in `context`.
- The CLI records process start and exit, command selection, TUI transitions,
  and crash diagnostics. A hard kill or native runtime abort can bypass the
  JavaScript exit listener. The last synchronous event remains useful.
- Agent work adds `sessionId` when available, a unique `turnId`, `operation`,
  model, provider and execution role. Nested work carries `parentTurnId`.
  Detached workers inherit the trace and receive parent session and delegation
  identifiers from the job. Startup events can precede session creation.
- `MUONROI_LOG_LEVEL` filters ordinary diagnostics. Supported levels are
  `debug`, `info` (default), `warn` and `error`. Lifecycle, crash, operational
  breadcrumbs, explicitly enabled probes and typed report events are independent.
  LLM wire diagnostics require `MUONROI_DEBUG_LLM_WIRE=1`.
- The host intercepts legacy console diagnostics and JavaScript stderr. Headless
  stderr capture is restricted to tagged diagnostic lines. Command output,
  progress, model responses and stdout protocols must remain usable by callers.
  `MUONROI_TUI_STDERR_MIRROR=0` disables the stderr mirror.
- Redaction covers enrolled credentials, recognized secret patterns and
  sensitive object fields. Permission audits can contain redacted commands.
  Treat the files as private. Avoid logging raw prompts, arguments or responses.

## Storage and migration

At 25 MiB the next write seals the current file as `.1`, then `.2`, and so on.
The current part always uses the unsuffixed name. The default retention window
is 14 UTC dates including today. Set `MUONROI_LOG_RETENTION_DAYS` to a positive
integer up to 36500 before starting the CLI to keep a longer history. Retention
also applies to cost, decision, budget and integration-health report records.
Cleanup runs on the first write to a daily file in each process and only matches
the application's daily filenames.

Old diagnostic paths and individual debug path overrides no longer redirect
writes. Set `MUONROI_CLI_HOME` to relocate the whole CLI home. Old cost, decision,
PIL and health files are read-only inputs, merged with new `kind=report` rows.
Existing log files are not moved. SQLite session history and interaction queries,
the product spend ledger, pending tool recovery, tool output, and Experience Engine
input files retain their own data contracts. The central timeline records
operational metadata without copying the full transcript or replay payload.

Scheduled jobs keep their answer (stdout only) in `output.txt`. The schedule
reader falls back to historical `run.log` files. The separate Experience Engine
brain service owns its process output, referenced by its pidfile. The CLI
records its own diagnostics through the application writer.

## Adding instrumentation

Use `logger.file(level, namespace, message, context)` for ordinary diagnostics,
or the matching `logger.info`, `logger.warn` and other level methods if a terminal
message is also appropriate. Host adapters use `appendDiagnostic` for events
with their own activation policy. Typed reports use `appendReportEvent` and
`readReportEvents`. All paths end at the same synchronous writer in
`src/utils/logger.ts`. Use `withLogContext` for nested asynchronous scopes.
Never create a new log file or put a raw command line into a scope.
