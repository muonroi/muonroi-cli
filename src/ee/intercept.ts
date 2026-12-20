import { logger } from "../utils/logger.js";
import {
  getCachedAuthToken,
  getCachedServerBaseUrl,
  getCachedServerTimeoutMs,
  loadEEAuthToken,
  refreshAuthToken,
} from "./auth.js";
import type { CreateEEClientOpts } from "./client.js";
import { createEEClient } from "./client.js";
import { emitMatches } from "./render.js";
import { buildScope } from "./scope.js";
import { getTenantId } from "./tenant.js";
import type { InterceptRequest, InterceptResponse, Scope } from "./types.js";

// ─── Surfaced-state tracking for prompt-stale reconciliation ─────────────────
let _lastSurfacedIds: string[] = [];
let _lastSurfacedTimestamp: string | null = null;

// Most-recent match batch with collection info — drives Ctrl+N user feedback.
// Separate from _lastSurfacedIds (which may include IDs from PIL Layer 3
// injection where we don't have the collection).
let _lastSurfacedMatches: Array<{ principleUuid: string; collection: string }> = [];

export function getLastSurfacedMatches(): Array<{ principleUuid: string; collection: string }> {
  return _lastSurfacedMatches.map((m) => ({ ...m }));
}

export function setLastSurfacedMatches(matches: Array<{ principleUuid: string; collection: string }>): void {
  _lastSurfacedMatches = matches.filter((m) => m.principleUuid && m.collection).map((m) => ({ ...m }));
}

export function clearLastSurfacedMatches(): void {
  _lastSurfacedMatches = [];
}

/**
 * Returns the last surfaced suggestion IDs and timestamp from the most recent
 * intercept call that returned matches. Used by prompt-stale reconciliation
 * callers (compact, clear, session-end).
 */
export function getLastSurfacedState(): { surfacedIds: string[]; timestamp: string } {
  return {
    surfacedIds: [..._lastSurfacedIds],
    timestamp: _lastSurfacedTimestamp ?? new Date().toISOString(),
  };
}

/**
 * Allows non-HTTP code paths (e.g. PIL Layer 3 bridge search) to register
 * point IDs they injected into the prompt. These IDs join the HTTP-intercept
 * surfaced IDs for prompt-stale reconciliation.
 */
export function updateLastSurfacedState(ids: string[]): void {
  if (ids.length === 0) return;
  _lastSurfacedIds = [...ids];
  _lastSurfacedTimestamp = new Date().toISOString();
}

/**
 * Resets surfaced state to empty. Called after prompt-stale reconciliation
 * dispatches so the same IDs are not re-reported on the next turn.
 */
export function resetLastSurfacedState(): void {
  _lastSurfacedIds = [];
  _lastSurfacedTimestamp = null;
}

/**
 * Module-level default EE client instance (lazy-initialized on first use).
 * Use setDefaultEEClient() to inject a custom client (e.g. in tests or at boot
 * after loading auth token from config).
 */
let _defaultClient: ReturnType<typeof createEEClient> | null = null;

export function setDefaultEEClient(c: ReturnType<typeof createEEClient>): void {
  _defaultClient = c;
}

export function getDefaultEEClient(): ReturnType<typeof createEEClient> {
  return (_defaultClient ??= configuredClient());
}

/**
 * Call the EE intercept endpoint using the default client.
 * Blocks until a decision is received or the timeout elapses (falls back to allow).
 *
 * Phase 1: requires tenantId + scope explicitly.
 * - On 401 (surfaced as reason='auth-required'): refreshes token, rebuilds client, retries once.
 * - On allow + matches[]: emits rendered ⚠ lines via render sink.
 */
export async function intercept(req: InterceptRequest, opts?: CreateEEClientOpts): Promise<InterceptResponse> {
  const client = opts ? createEEClient(opts) : getDefaultEEClient();
  let resp = await client.intercept(req);

  // 401 refresh path: client surfaces 401 as { decision: 'allow', reason: 'auth-required' }
  if ((resp as any).reason === "auth-required") {
    await refreshAuthToken();
    _defaultClient = configuredClient();
    resp = await getDefaultEEClient().intercept(req);
  }

  // Emit rendered warnings for allow + matches
  if (resp.decision === "allow" && resp.matches) {
    emitMatches(resp.matches);
  }

  // Track surfaced IDs for prompt-stale reconciliation
  if (resp.surfacedIds && resp.surfacedIds.length > 0) {
    _lastSurfacedIds = [...resp.surfacedIds];
    _lastSurfacedTimestamp = new Date().toISOString();
  } else if (resp.matches && resp.matches.length > 0) {
    _lastSurfacedIds = resp.matches.map((m) => m.principle_uuid);
    _lastSurfacedTimestamp = new Date().toISOString();
  }
  // Track matches with collection for user feedback (Ctrl+N noise).
  if (resp.matches && resp.matches.length > 0) {
    setLastSurfacedMatches(
      resp.matches
        .filter((m) => m.collection)
        .map((m) => ({ principleUuid: m.principle_uuid, collection: m.collection as string })),
    );
  }

  return resp;
}

/**
 * @deprecated — pass tenantId + scope explicitly. This helper fills defaults
 * for Phase 0 callers that haven't been migrated yet.
 *
 * Fills tenantId='local' and scope (computed via buildScope({ cwd })) when omitted.
 */
export async function interceptWithDefaults(
  req: Omit<InterceptRequest, "tenantId" | "scope"> & Partial<Pick<InterceptRequest, "tenantId" | "scope">>,
): Promise<InterceptResponse> {
  const tenantId = req.tenantId ?? getTenantId();
  const scope: Scope = req.scope ?? (await buildScope({ cwd: req.cwd }));
  return intercept({
    toolName: req.toolName,
    toolInput: req.toolInput,
    cwd: req.cwd,
    tenantId,
    scope,
    ...(req.context ? { context: req.context } : {}),
  });
}

/**
 * Bootstrap the EE client with auth token from ~/.experience/config.json.
 * Called once at session boot.
 */
export async function bootstrapEEClient(home?: string): Promise<void> {
  await loadEEAuthToken({ home });
  _defaultClient = configuredClient();
}

/**
 * EE init for a detached background worker (`--background-task-file`). The child
 * returns before the main boot loads ~/.experience/config.json, and its Orchestrator
 * runs with persistSession:false, so _initFlow's bootstrap never fires: the first
 * getDefaultEEClient() then caches a localhost client for the whole process.
 * bootstrapEEClient also rebuilds the default client, so one cached earlier is replaced.
 */
export async function bootstrapBackgroundWorkerEE(): Promise<void> {
  try {
    await bootstrapEEClient();
  } catch (err) {
    logger.warn("ee", "Background worker EE bootstrap failed; EE calls use the default endpoint", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function configuredClient(): ReturnType<typeof createEEClient> {
  return createEEClient({
    baseUrl: getCachedServerBaseUrl() ?? undefined,
    authToken: getCachedAuthToken() ?? undefined,
    readAuthToken: getCachedAuthToken("read") ?? undefined,
    timeoutMs: getCachedServerTimeoutMs() ?? undefined,
  });
}
