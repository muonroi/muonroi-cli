// src/product-loop/ideal-trace.ts
//
// Env-gated diagnostic tracer for the /ideal → council → sprint path.
//
// WHY THIS EXISTS
// ---------------
// "blocker 5" — the observed but non-deterministic "Plan locked → idle" stall
// after the sprint-planning debate synthesis — could not be root-caused from a
// harness run because greenfield almost always halts at CB3 first, and the tail
// path (post-debate menu → persist → writeDecisionsLock → stats → return, then
// sprint-runner's Implementation stage) has no durable breadcrumb. When the flow
// goes idle mid-tail, there is nothing to say WHICH line was last reached.
//
// This tracer writes one synchronous JSONL line per choke point when
// `MUONROI_IDEAL_TRACE` is set. Synchronous (`appendFileSync`) is deliberate: if
// the process hangs or is killed at the stall, the LAST line in the file is the
// last point the flow reached — an async write could be lost to an unflushed
// buffer. Unset → zero behaviour change (no file, no stderr, single env read).
//
// A legacy path value still enables tracing. All records use the application log.

import { appendDiagnostic } from "../utils/logger.js";

export function isIdealTraceEnabled(): boolean {
  const raw = process.env.MUONROI_IDEAL_TRACE;
  return !!raw && raw !== "0" && raw !== "false";
}

export function idealTrace(marker: string, extra?: Record<string, unknown>): void {
  if (isIdealTraceEnabled()) appendDiagnostic("debug", "ideal", marker, extra);
}
