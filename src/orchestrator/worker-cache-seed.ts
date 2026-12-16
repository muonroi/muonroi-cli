/**
 * Prompt-cache seed for detached workers.
 *
 * Detached workers run with `persistSession: false`, so the Agent has no session
 * id and `computePromptCacheKey(undefined)` returns no key — every worker call
 * is routed by OpenAI's content auto-hash instead of a stable key. The host
 * supplies a seed that stands in for the session id. `parent-model` mirrors the
 * Codex CLI child-key shape (`"{source}:{parent_thread_id}"`), so sibling workers
 * of one parent on one model share a cache bucket.
 *
 * MUONROI_WORKER_CACHE_SEED: `parent-model` (default) | `delegation` | `off`.
 */

export type WorkerCacheSeedMode = "parent-model" | "delegation" | "off";

const DEFAULT_MODE: WorkerCacheSeedMode = "parent-model";

/** Unknown / empty values fall back to the default. */
export function resolveWorkerCacheSeedMode(raw: string | undefined): WorkerCacheSeedMode {
  const value = raw?.trim().toLowerCase();
  if (value === "parent-model" || value === "delegation" || value === "off") return value;
  return DEFAULT_MODE;
}

export function workerPromptCacheSeed(args: {
  mode: WorkerCacheSeedMode;
  parentSessionId?: string;
  model: string;
  delegationId: string;
}): string | undefined {
  switch (args.mode) {
    case "off":
      return undefined;
    case "delegation":
      return `delegation:${args.delegationId}`;
    case "parent-model":
      // Without a parent session there is nothing to share a bucket with.
      return args.parentSessionId ? `worker:${args.parentSessionId}:${args.model}` : undefined;
  }
}
