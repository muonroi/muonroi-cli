/**
 * Experience Engine render sink: routes EE render output (warnings, chunks) into the chat stream of the
 * orchestrator turn that is running (`setActiveEeYield`), and drops it when none is.
 * `installEeRenderSink()` wires the sink once from the entry.
 */
import { setRenderSink } from "../../ee/render.js";
import type { StreamChunk } from "../../types/index.js";

// ── EE render sink wiring (CQ-16a) ─────────────────────────────────────────
// Single-orchestrator-at-a-time invariant holds (no multi-session concurrency in v1.6).
// Sink routes experience_warning chunks into the active orchestrator's chat stream.
// When no active stream (headless / idle): drop silently — never leak to stderr in TUI.
let _activeEeYield: ((chunk: StreamChunk) => void) | null = null;

export function setActiveEeYield(fn: ((chunk: StreamChunk) => void) | null): void {
  _activeEeYield = fn;
}

export function installEeRenderSink(): void {
  setRenderSink((lineOrChunk) => {
    if (!_activeEeYield) return; // drop silently when no TUI active
    const chunk: StreamChunk =
      typeof lineOrChunk === "string"
        ? { type: "experience_warning" as StreamChunk["type"], content: lineOrChunk }
        : lineOrChunk;
    _activeEeYield(chunk);
  });
}
