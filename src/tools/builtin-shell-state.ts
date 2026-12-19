/**
 * One job: own the process-global bash state that outlives a registry rebuild —
 * the session-keyed canonical-repeat detector and the safety-approval map the
 * tool engine fills when the user approves a blocked command.
 */

/**
 * Phase 4R: session-scoped bash repeat detector state.
 *
 * Previously the `lastBashCanonical` / `lastBashRunId` lived in the closure
 * of `createBuiltinTools()`. Every askcard answer / sub-agent invocation
 * rebuilds the tool registry, wiping that state and letting cheap models
 * re-run identical `grep` calls across turns (baseline session
 * `77cd2e11c6a5` did this 9 times in a row).
 *
 * We now key the state by sessionId on a process-global Map so the detector
 * sees identical canonical commands no matter how many times the registry
 * is rebuilt within the same session. When no sessionId is provided we
 * synthesise a unique fallback key per registry instance, preserving the
 * legacy per-closure semantics for callers that haven't been wired yet.
 */
export interface BashRepeatEntry {
  lastCanonical: string | null;
  lastRunId: string | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __muonroiBashRepeatState: Map<string, BashRepeatEntry> | undefined;
  // eslint-disable-next-line no-var
  var __muonroiSafetyApproved: Map<string, { kind: "once" | "session"; command: string }> | undefined;
}

export function getSafetyApprovedMap(): Map<string, { kind: "once" | "session"; command: string }> {
  if (!globalThis.__muonroiSafetyApproved) {
    globalThis.__muonroiSafetyApproved = new Map();
  }
  return globalThis.__muonroiSafetyApproved;
}

export function getBashRepeatState(): Map<string, BashRepeatEntry> {
  if (!globalThis.__muonroiBashRepeatState) {
    globalThis.__muonroiBashRepeatState = new Map<string, BashRepeatEntry>();
  }
  return globalThis.__muonroiBashRepeatState;
}

let __anonRepeatCounter = 0;
export function resolveBashRepeatKey(sessionId: string | undefined): string {
  if (sessionId && sessionId.length > 0) return sessionId;
  __anonRepeatCounter += 1;
  return `__no_session__:${process.pid}:${Date.now()}:${__anonRepeatCounter}`;
}
