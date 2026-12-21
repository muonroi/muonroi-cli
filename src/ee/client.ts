import * as os from "node:os";
import { classifyEeError, logEeFailure } from "../utils/ee-logger.js";
import { redactor } from "../utils/redactor.js";
import { drainQueue, enqueue } from "./offline-queue.js";
import type {
  ColdRouteRequest,
  ColdRouteResponse,
  EEClient,
  EEEvolveResponse,
  EEGatesResponse,
  EEGraphResponse,
  EEImportResponse,
  EESearchResponse,
  EEShareResponse,
  EEStatsResponse,
  EETimelineResponse,
  EEUserResponse,
  ExtractRequest,
  ExtractResponse,
  FeedbackPayload,
  InterceptMatch,
  InterceptRequest,
  InterceptResponse,
  PostToolPayload,
  PromptStaleRequest,
  PromptStaleResponse,
  RouteFeedbackPayload,
  RouteHistoryResponse,
  RouteModelRequest,
  RouteModelResponse,
  RouteTaskRequest,
  RouteTaskResponse,
} from "./types.js";

const DEFAULT_BASE = "http://localhost:8082";

function relativizePath(p: string): string {
  if (!p) return p;
  let normalized = p.replace(/\\/g, "/");
  const home = os.homedir().replace(/\\/g, "/");
  const normalizedHome = home.endsWith("/") ? home.slice(0, -1) : home;
  if (normalized === normalizedHome || normalized.startsWith(normalizedHome + "/")) {
    normalized = "~" + normalized.slice(normalizedHome.length);
  }
  return normalized;
}

function redactPayload<T>(payload: T): T {
  if (!payload) return payload;
  try {
    return JSON.parse(redactor.redact(JSON.stringify(payload))) as T;
  } catch {
    return payload;
  }
}

/**
 * Intercept timeout budget.
 * Local: 100ms (localhost p99 is <10ms, 100ms catches wedged server).
 * Thin-client: 10000ms (VPS needs embedding + Qdrant + brain route via external API).
 */
const DEFAULT_LOCAL_TIMEOUT_MS = 100;
const DEFAULT_REMOTE_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 3000;

function isRemoteUrl(url: string): boolean {
  return !url.includes("localhost") && !url.includes("127.0.0.1") && !url.includes("[::1]");
}

function defaultTimeoutForBase(baseUrl: string): number {
  return isRemoteUrl(baseUrl) ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS;
}

// ─── Rate-limited unreachable log ─────────────────────────────────────────────
let lastUnreachableLogMs = 0;
const UNREACHABLE_LOG_INTERVAL_MS = 60_000;

function logUnreachable(reason: string): void {
  const now = Date.now();
  if (now - lastUnreachableLogMs > UNREACHABLE_LOG_INTERVAL_MS) {
    lastUnreachableLogMs = now;
    console.warn(`[muonroi-cli] EE unreachable (${reason}); intercept short-circuiting to allow.`);
  }
}

// ─── Circuit breaker ──────────────────────────────────────────────────────────
type CircuitState = "closed" | "open" | "half-open";

const CIRCUIT_FAILURE_THRESHOLD = 3; // consecutive failures before opening
const CIRCUIT_OPEN_DURATION_MS = 30_000; // stay open for 30s
const CIRCUIT_RESET_TIMEOUT_MS = 60_000; // reset consecutive counter after 60s idle

let _circuitState: CircuitState = "closed";
let _consecutiveFailures = 0;
let _circuitOpenedAt = 0;
let _lastFailureAt = 0;

function recordCircuitSuccess(drainOpts?: {
  fetchImpl: typeof fetch;
  headers: Record<string, string>;
  baseUrl: string;
}): void {
  _circuitState = "closed";
  _consecutiveFailures = 0;
  if (drainOpts) {
    drainQueue(drainOpts.fetchImpl, drainOpts.headers, drainOpts.baseUrl);
  }
}

function recordCircuitFailure(): void {
  const now = Date.now();
  // Reset counter if last failure was long ago (stale state)
  if (now - _lastFailureAt > CIRCUIT_RESET_TIMEOUT_MS) _consecutiveFailures = 0;
  _lastFailureAt = now;
  _consecutiveFailures++;
  if (_consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    _circuitState = "open";
    _circuitOpenedAt = now;
    console.warn(
      `[muonroi-cli] EE circuit breaker OPEN after ${_consecutiveFailures} consecutive failures. ` +
        `Skipping intercept calls for ${CIRCUIT_OPEN_DURATION_MS / 1000}s.`,
    );
  }
}

/**
 * Returns true if the circuit allows a request through.
 * Transitions open→half-open after CIRCUIT_OPEN_DURATION_MS.
 */
function circuitAllows(): boolean {
  if (_circuitState === "closed") return true;
  if (_circuitState === "open") {
    if (Date.now() - _circuitOpenedAt >= CIRCUIT_OPEN_DURATION_MS) {
      _circuitState = "half-open";
      return true; // let one probe through
    }
    return false;
  }
  // half-open: allow exactly one probe
  return true;
}

// ─── Intercept response cache ─────────────────────────────────────────────────
const CACHE_TTL_MS = 5 * 60_000; // 5 minutes
const CACHE_MAX_ENTRIES = 200;

interface CacheEntry {
  response: InterceptResponse;
  expiresAt: number;
}

const _interceptCache = new Map<string, CacheEntry>();

function cacheKey(req: InterceptRequest): string {
  // Normalize toolInput to a stable JSON string (sort keys for maps)
  try {
    const inputStr = JSON.stringify(req.toolInput, Object.keys(req.toolInput as object).sort());
    return `${req.toolName}|${inputStr}|${JSON.stringify(req.scope)}`;
  } catch {
    return `${req.toolName}|__unstringifiable__|${JSON.stringify(req.scope)}`;
  }
}

function getCached(req: InterceptRequest): InterceptResponse | null {
  const key = cacheKey(req);
  const entry = _interceptCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    _interceptCache.delete(key);
    return null;
  }
  return entry.response;
}

function setCached(req: InterceptRequest, response: InterceptResponse): void {
  // Only cache allow decisions — block decisions must always re-evaluate
  if (response.decision !== "allow") return;
  if (_interceptCache.size >= CACHE_MAX_ENTRIES) {
    // Evict oldest entry
    const oldest = _interceptCache.keys().next().value;
    if (oldest) _interceptCache.delete(oldest);
  }
  _interceptCache.set(cacheKey(req), {
    response,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

/** Clear intercept cache — for tests and /doctor command. */
export function clearInterceptCache(): void {
  _interceptCache.clear();
}

export function getCircuitState(): CircuitState {
  return _circuitState;
}

/** Reset circuit breaker and cache — for tests only. */
export function resetEEClientState(): void {
  _interceptCache.clear();
  _circuitState = "closed";
  _consecutiveFailures = 0;
  _circuitOpenedAt = 0;
  _lastFailureAt = 0;
  lastUnreachableLogMs = 0;
}

// ─── Server response normalizer ──────────────────────────────────────────────

/**
 * Normalize server response into InterceptResponse.
 * Server returns: { suggestions, hasSuggestions, surfacedIds, route }
 * Client expects: { decision, matches?, suggestions?, surfacedIds?, reason? }
 */
function normalizeInterceptResponse(raw: Record<string, unknown>): InterceptResponse {
  if (raw.decision === "allow" || raw.decision === "block") {
    return raw as unknown as InterceptResponse;
  }
  const suggestions = raw.suggestions as string | null;
  const surfacedIds = Array.isArray(raw.surfacedIds)
    ? (raw.surfacedIds as Array<Record<string, unknown>>).map((s) => String(s.id ?? s))
    : [];
  const matches: InterceptMatch[] = Array.isArray(raw.surfacedIds)
    ? (raw.surfacedIds as Array<Record<string, unknown>>).map((s) => ({
        principle_uuid: String(s.id ?? ""),
        embedding_model_version: "unknown",
        confidence: typeof s.hitCount === "number" ? Math.min(1, s.hitCount / 10) : 0.5,
        why: String(s.solution ?? ""),
        message: String(s.solution ?? ""),
        scope_label: String(s.scope?.toString() ?? "global"),
        last_matched_at: String(s.lastHitAt ?? new Date().toISOString()),
        ...(typeof s.collection === "string" ? { collection: s.collection } : {}),
      }))
    : [];
  return {
    decision: "allow",
    matches: matches.length > 0 ? matches : undefined,
    suggestions: suggestions ? [suggestions] : undefined,
    surfacedIds: surfacedIds.length > 0 ? surfacedIds : undefined,
  };
}

// ─── Client factory ───────────────────────────────────────────────────────────

export interface CreateEEClientOpts {
  baseUrl?: string;
  authToken?: string;
  readAuthToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Create an EE HTTP client with intercept cache + circuit breaker.
 *
 * Graceful-degradation rules:
 * - intercept: cache hit → 0ms. Circuit open → 0ms allow. Timeout/error → allow + warn once/min.
 * - posttool/feedback/touch: fire-and-forget, never block orchestrator (B-4).
 */
export function createEEClient(opts: CreateEEClientOpts = {}): EEClient {
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE;
  const authToken = opts.authToken;
  const interceptTimeoutMs = opts.timeoutMs ?? defaultTimeoutForBase(baseUrl);
  // posttool is AWAITED by the PostToolUse hook (src/hooks/index.ts) on the hot
  // path, yet is semantically fire-and-forget telemetry. Bound it on the same
  // per-base budget as intercept so a reachable-but-wedged server (accepts TCP,
  // never responds) can never hang the hook / stall the orchestrator.
  const postToolTimeoutMs = defaultTimeoutForBase(baseUrl);
  const f = opts.fetchImpl ?? fetch;

  function headers(token = authToken): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  return {
    async health(): Promise<{ ok: boolean; status: number }> {
      const startedAt = Date.now();
      try {
        const resp = await f(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(DEFAULT_HEALTH_TIMEOUT_MS),
        });
        return { ok: resp.ok, status: resp.status };
      } catch (err) {
        // status:0 means "no response" and says nothing about WHY. Timeout, DNS,
        // refused connection and TLS failure all degrade to the same shape, so a
        // bare catch here leaves an agent with an unfalsifiable symptom — exactly
        // what happened on 2026-07-17, when status:0 was really the server
        // blocking its event loop.
        logEeFailure("client.health", classifyEeError(err), err, {
          elapsedMs: Date.now() - startedAt,
          budgetMs: DEFAULT_HEALTH_TIMEOUT_MS,
        });
        return { ok: false, status: 0 };
      }
    },

    async intercept(req: InterceptRequest): Promise<InterceptResponse> {
      const redactedReq = {
        ...req,
        cwd: relativizePath(req.cwd),
      };
      // 1. Cache hit — skip network entirely
      const cached = getCached(redactedReq);
      if (cached) return cached;

      // 2. Circuit breaker — skip if open
      if (!circuitAllows()) {
        return { decision: "allow", reason: "circuit-open" };
      }

      try {
        const resp = await f(`${baseUrl}/api/intercept`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactPayload({ ...redactedReq, skipRoute: true })),
          signal: AbortSignal.timeout(interceptTimeoutMs),
        });
        if (!resp.ok) {
          if (resp.status === 401) {
            return { decision: "allow", reason: "auth-required" };
          }
          logUnreachable(`status ${resp.status}`);
          recordCircuitFailure();
          return { decision: "allow", reason: "ee-unreachable" };
        }
        const raw = (await resp.json()) as Record<string, unknown>;
        const result = normalizeInterceptResponse(raw);
        recordCircuitSuccess({ fetchImpl: f, headers: headers(), baseUrl });
        setCached(redactedReq, result);
        return result;
      } catch (err) {
        logUnreachable((err as Error).name ?? "error");
        recordCircuitFailure();
        return { decision: "allow", reason: "ee-unreachable" };
      }
    },

    async posttool(payload: PostToolPayload): Promise<void> {
      const redactedPayload = {
        ...payload,
        cwd: relativizePath(payload.cwd),
      };
      await f(`${baseUrl}/api/posttool`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(redactPayload(redactedPayload)),
        signal: AbortSignal.timeout(postToolTimeoutMs),
      }).catch((err) => {
        logEeFailure("client.posttool", classifyEeError(err), err);
        /* fire-and-forget error swallowed */
      });
    },

    async routeModel(req: RouteModelRequest, signal?: AbortSignal): Promise<RouteModelResponse | null> {
      try {
        const redactedReq = {
          ...req,
          cwd: relativizePath(req.cwd),
        };
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 250);
        if (signal) signal.addEventListener("abort", () => ctrl.abort());
        const resp = await f(`${baseUrl}/api/route-model`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactPayload(redactedReq)),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (!resp.ok) return null;
        return (await resp.json()) as RouteModelResponse;
      } catch {
        return null;
      }
    },

    async coldRoute(req: ColdRouteRequest, signal?: AbortSignal): Promise<ColdRouteResponse | null> {
      try {
        const redactedReq = {
          ...req,
          cwd: relativizePath(req.cwd),
        };
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 1000);
        if (signal) signal.addEventListener("abort", () => ctrl.abort());
        const resp = await f(`${baseUrl}/api/cold-route`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactPayload(redactedReq)),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (!resp.ok) return null;
        return (await resp.json()) as ColdRouteResponse;
      } catch {
        return null;
      }
    },

    feedback(payload: FeedbackPayload): void {
      const redactedPayload = redactPayload(payload);
      f(`${baseUrl}/api/feedback`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(redactedPayload),
      }).catch((err) => {
        logEeFailure("client.feedback", classifyEeError(err), err);
        void enqueue({ endpoint: "/api/feedback", body: redactedPayload, enqueuedAt: Date.now() });
      });
    },

    /**
     * User-driven noise feedback — matches the `exp-feedback` helper payload
     * shape (pointId + collection + verdict='IRRELEVANT' + reason). Surfaces
     * the EE scope-narrowing path (wrong_language / wrong_repo / wrong_task /
     * stale_rule). Fire-and-forget; queued offline like standard feedback.
     */
    noiseFeedback(payload: {
      pointId: string;
      collection: string;
      reason: "wrong_repo" | "wrong_language" | "wrong_task" | "stale_rule";
    }): void {
      const body = redactPayload({ ...payload, verdict: "IRRELEVANT" as const });
      f(`${baseUrl}/api/feedback`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
      }).catch((err) => {
        logEeFailure("client.noiseFeedback", classifyEeError(err), err);
        void enqueue({ endpoint: "/api/feedback", body, enqueuedAt: Date.now() });
      });
    },

    touch(principle_uuid: string, tenantId: string): void {
      f(`${baseUrl}/api/principle/touch?id=${encodeURIComponent(principle_uuid)}`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ tenantId }),
      }).catch((err) => {
        logEeFailure("client.touch", classifyEeError(err), err);
        /* fire-and-forget */
      });
    },

    // ─── P0: Route feedback (fire-and-forget) ─────────────────────────────────
    routeFeedback(payload: RouteFeedbackPayload): void {
      const redactedPayload = redactPayload(payload);
      f(`${baseUrl}/api/route-feedback`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(redactedPayload),
      }).catch((err) => {
        logEeFailure("client.routeFeedback", classifyEeError(err), err);
        /* fire-and-forget */
      });
    },

    // ─── P1: Prompt-stale reconciliation ──────────────────────────────────────
    async promptStale(req: PromptStaleRequest): Promise<PromptStaleResponse | null> {
      const redactedReq = redactPayload({
        ...req,
        nextPromptMeta: req.nextPromptMeta
          ? {
              ...req.nextPromptMeta,
              cwd: req.nextPromptMeta.cwd ? relativizePath(req.nextPromptMeta.cwd) : undefined,
            }
          : undefined,
      });
      try {
        const resp = await f(`${baseUrl}/api/prompt-stale`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactedReq),
          signal: AbortSignal.timeout(2000),
        });
        if (!resp.ok) {
          void enqueue({ endpoint: "/api/prompt-stale", body: redactedReq, enqueuedAt: Date.now() });
          return null;
        }
        return (await resp.json()) as PromptStaleResponse;
      } catch {
        void enqueue({ endpoint: "/api/prompt-stale", body: redactedReq, enqueuedAt: Date.now() });
        return null;
      }
    },

    // ─── P1: Session extract ──────────────────────────────────────────────────
    async extract(req: ExtractRequest, signal?: AbortSignal): Promise<ExtractResponse | null> {
      const redactedReq = redactPayload({
        ...req,
        projectPath: relativizePath(req.projectPath),
      });
      try {
        const resp = await f(`${baseUrl}/api/extract`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactedReq),
          signal: signal ?? AbortSignal.timeout(10_000),
        });
        if (!resp.ok) {
          void enqueue({ endpoint: "/api/extract", body: redactedReq, enqueuedAt: Date.now() });
          return null;
        }
        return (await resp.json()) as ExtractResponse;
      } catch {
        void enqueue({ endpoint: "/api/extract", body: redactedReq, enqueuedAt: Date.now() });
        return null;
      }
    },

    ...knowledgeMethods(baseUrl, f, headers, opts),
    ...contextMethods(baseUrl, f, headers, authToken),
  };
}

function knowledgeMethods(
  baseUrl: string,
  f: typeof fetch,
  headers: (token?: string) => Record<string, string>,
  opts: CreateEEClientOpts,
): Pick<
  EEClient,
  | "stats"
  | "graph"
  | "timeline"
  | "gates"
  | "evolve"
  | "sharePrinciple"
  | "importPrinciple"
  | "routeTask"
  | "routeHistory"
> {
  return {
    // ─── P2: Knowledge visibility endpoints ───────────────────────────────────
    async stats(since?: string): Promise<EEStatsResponse | null> {
      try {
        const qs = since ? `?since=${encodeURIComponent(since)}` : "";
        const resp = await f(`${baseUrl}/api/stats${qs}`, {
          headers: headers(opts.readAuthToken),
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEStatsResponse;
      } catch (err) {
        logEeFailure("client.stats", classifyEeError(err), err);
        return null;
      }
    },

    async graph(id: string): Promise<EEGraphResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/graph?id=${encodeURIComponent(id)}`, {
          headers: headers(),
          signal: AbortSignal.timeout(3000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEGraphResponse;
      } catch (err) {
        logEeFailure("client.graph", classifyEeError(err), err);
        return null;
      }
    },

    async timeline(topic: string): Promise<EETimelineResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/timeline?topic=${encodeURIComponent(topic)}`, {
          headers: headers(),
          signal: AbortSignal.timeout(3000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EETimelineResponse;
      } catch (err) {
        logEeFailure("client.timeline", classifyEeError(err), err);
        return null;
      }
    },

    async gates(): Promise<EEGatesResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/gates`, {
          headers: headers(opts.readAuthToken),
          signal: AbortSignal.timeout(3000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEGatesResponse;
      } catch (err) {
        logEeFailure("client.gates", classifyEeError(err), err);
        return null;
      }
    },

    async evolve(trigger?: string): Promise<EEEvolveResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/evolve`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ trigger: trigger ?? "cli" }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEEvolveResponse;
      } catch (err) {
        logEeFailure("client.evolve", classifyEeError(err), err);
        return null;
      }
    },

    async sharePrinciple(principleId: string): Promise<EEShareResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/principles/share`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ principleId }),
          signal: AbortSignal.timeout(3000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEShareResponse;
      } catch (err) {
        logEeFailure("client.sharePrinciple", classifyEeError(err), err);
        return null;
      }
    },

    async importPrinciple(data: unknown): Promise<EEImportResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/principles/import`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ principle: data }),
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEImportResponse;
      } catch (err) {
        logEeFailure("client.importPrinciple", classifyEeError(err), err);
        return null;
      }
    },

    // ─── Task routing ───────────────────────────────────────────────────────
    async routeTask(req: RouteTaskRequest): Promise<RouteTaskResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/route-task`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(req),
          signal: AbortSignal.timeout(3000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as RouteTaskResponse;
      } catch (err) {
        logEeFailure("client.routeTask", classifyEeError(err), err);
        return null;
      }
    },

    async routeHistory(task: string, timeoutMs = 1500): Promise<RouteHistoryResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/route-history`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactPayload({ task })),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as RouteHistoryResponse;
      } catch (err) {
        logEeFailure("client.routeHistory", classifyEeError(err), err);
        return null;
      }
    },
  };
}

function contextMethods(
  baseUrl: string,
  f: typeof fetch,
  headers: (token?: string) => Record<string, string>,
  authToken: CreateEEClientOpts["authToken"],
): Pick<EEClient, "search" | "recall" | "user" | "brainProxy" | "pilContext"> {
  return {
    // ─── Semantic search ────────────────────────────────────────────────────
    async search(
      query: string,
      opts?: import("./types.js").EESearchOptions | number,
    ): Promise<EESearchResponse | null> {
      // Backwards-compat: allow `search(q, 5)` as well as `search(q, { limit: 5, collections: [...] })`.
      const o = typeof opts === "number" ? { limit: opts } : (opts ?? {});
      const body: Record<string, unknown> = { query, limit: o.limit ?? 10 };
      if (Array.isArray(o.collections) && o.collections.length > 0) body.collections = o.collections;
      const timeoutMs = o.timeoutMs ?? 3000;
      try {
        const resp = await f(`${baseUrl}/api/search`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(body),
          signal: o.signal ?? AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EESearchResponse;
      } catch (err) {
        logEeFailure("client.search", classifyEeError(err), err);
        return null;
      }
    },

    // ─── Active recall (recallMode) ───────────────────────────────────────────
    // Hits /api/recall (handleRecall), NOT /api/search. This is the fixed
    // semantic-recall pipeline: 3 collections merged by raw cosine, integrity
    // gates kept, records a surface so the returned `[id col]` handles can be
    // reinforced via exp-feedback. Same path exp-recall.js uses. Returns null on
    // any error/timeout — matches this client's documented circuit-breaker
    // contract (callers map null → "EE unavailable"; the tool layer surfaces it).
    async recall(
      query: string,
      opts: import("./types.js").EERecallOptions = {},
    ): Promise<import("./types.js").EERecallResponse | null> {
      const body: Record<string, unknown> = { query };
      if (opts.cwd) body.cwd = relativizePath(opts.cwd);
      if (opts.project) body.project_slug = opts.project;
      if (opts.repository)
        body.repository = { root: relativizePath(opts.repository.root), project: opts.repository.project };
      if (opts.strictProject) body.strict_project = true;
      if (opts.sourceSession) body.sourceSession = opts.sourceSession;
      // Per-stance recall weighting (item 3): forward the council stance/role so
      // the server weights recall collections toward what this stance cares about.
      if (opts.stance) body.stance = opts.stance;
      if (opts.role) body.role = opts.role;
      const redactedBody = redactPayload(body);
      // Server bounds the recall pipeline at ~8s internally (handleRecall's
      // AbortSignal.timeout(8000)); embedding + 3-leg search + network push real
      // wall-time past that (measured ~9.3s on a warm VPS). An 8s client ceiling
      // races the server and loses → spurious ee_unavailable. 15s gives margin
      // so a slow-but-valid recall still lands rather than being dropped.
      const timeoutMs = opts.timeoutMs ?? 15000;
      const startedAt = Date.now();
      try {
        const resp = await f(`${baseUrl}/api/recall`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(redactedBody),
          signal: opts.signal ?? AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) {
          // Keep returning null — callers map it to "EE unavailable" — but never
          // discard the status. Collapsing 429/401/500 into the same null a
          // timeout produces is what made the 2026-07-17 incident unfalsifiable
          // from the client: "is the server rate-limiting us?" could not be
          // answered without reading the server's source.
          let errorBody: unknown;
          try {
            errorBody = await resp.json();
          } catch (error) {
            logEeFailure("client.recall.errorBody", "error", error, { status: resp.status });
          }
          const serverError =
            errorBody && typeof errorBody === "object" ? (errorBody as { error?: unknown }).error : undefined;
          const projectRequired =
            resp.status === 400 &&
            typeof serverError === "string" &&
            serverError.startsWith("Cannot resolve a concrete project for strict recall");
          const redactedErrorBody = redactor.redact(JSON.stringify(errorBody) ?? "");
          logEeFailure("client.recall", "error", new Error(`HTTP ${resp.status}`), {
            status: resp.status,
            projectRequired,
            elapsedMs: Date.now() - startedAt,
            responseBody: (authToken ? redactedErrorBody.split(authToken).join("[REDACTED]") : redactedErrorBody).slice(
              0,
              2000,
            ),
          });
          opts.onHttpError?.({ status: resp.status, projectRequired });
          return null;
        }
        return (await resp.json()) as import("./types.js").EERecallResponse;
      } catch (err) {
        logEeFailure("client.recall", classifyEeError(err), err, {
          elapsedMs: Date.now() - startedAt,
          budgetMs: timeoutMs,
        });
        return null;
      }
    },

    // ─── User identity ──────────────────────────────────────────────────────
    async user(): Promise<EEUserResponse | null> {
      try {
        const resp = await f(`${baseUrl}/api/user`, {
          headers: headers(),
          signal: AbortSignal.timeout(1000),
        });
        if (!resp.ok) return null;
        return (await resp.json()) as EEUserResponse;
      } catch (err) {
        logEeFailure("client.user", classifyEeError(err), err);
        return null;
      }
    },

    async brainProxy(
      prompt: string,
      timeoutMs = 2000,
      options?: import("./types.js").BrainProxyOptions,
    ): Promise<string | null> {
      try {
        // Tight client-side ceiling (~150ms grace over caller's intent budget)
        // so we never wait longer than the PIL pipeline can use the result.
        // Server-side LLM has its own internal timeout from the same `timeoutMs`
        // we forward in the body — both ends abort together.
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs + 150);
        const body: Record<string, unknown> = { prompt, timeoutMs };
        if (options) {
          if (options.systemPrompt) body.systemPrompt = options.systemPrompt;
          if (options.responseFormat) body.responseFormat = options.responseFormat;
          if (options.model) body.model = options.model;
          if (options.maxTokens != null) body.maxTokens = options.maxTokens;
          if (options.provider) body.provider = options.provider;
          if (options.useExtractModel) body.useExtractModel = true;
        }
        const resp = await f(`${baseUrl}/api/brain`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (!resp.ok) return null;
        const data = (await resp.json()) as { ok?: boolean; result?: string | null };
        if (!data.ok || typeof data.result !== "string") return null;
        return data.result;
      } catch (err) {
        logEeFailure("client.brainProxy", classifyEeError(err), err);
        return null;
      }
    },

    async pilContext(prompt, options = {}) {
      const body = {
        prompt,
        locale_hint: options.localeHint,
        project_ctx: options.projectCtx,
        budget_ms: options.budgetMs,
        ...(options.intent ? { intent_kind: options.intent.kind, task_type: options.intent.taskType } : {}),
      };
      const timeoutMs = options.budgetMs ?? 1500;
      const signal = options.signal ?? AbortSignal.timeout(timeoutMs + 150);
      try {
        const resp = await f(`${baseUrl}/api/pil-context`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(body),
          signal,
        });
        if (!resp.ok) return null;
        return await resp.json();
      } catch (err) {
        logEeFailure("client.pilContext", classifyEeError(err), err);
        return null;
      }
    },
  };
}
