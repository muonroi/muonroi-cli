/**
 * src/utils/background-jobs.ts
 *
 * Shared vocabulary for work the main agent spawns and does NOT wait on:
 * background delegations (`delegate`, `task` with the explore agent) and
 * backgrounded shells (`bash background:true`, or a command bash auto-detects
 * as long-running).
 *
 * The spawning tools return a plain-text "started" line to the model, and that
 * same text is all the UI receives as the tool result. A started job is NOT a
 * finished one, so the UI recovers the job's id from that line and asks the
 * orchestrator for the job's live state instead of treating the tool result as
 * the outcome. The format and the parser live together here so they cannot
 * drift apart.
 */

export type BackgroundJobState = "running" | "done" | "failed";

export interface BackgroundDelegationState {
  state: BackgroundJobState;
  /** One-line result summary once the delegation has finished. */
  summary?: string;
}

export interface BackgroundProcessState {
  state: BackgroundJobState;
  exitCode: number | null;
}

/** Live state of every background job the current CLI process can see. */
export interface BackgroundJobSnapshot {
  workerApprovals?: import("../orchestrator/worker-approval.js").WorkerApprovalView[];
  /** Keyed by delegation id (e.g. "brisk-amber-fox"). */
  delegations: Record<string, BackgroundDelegationState>;
  /** Keyed by {@link processJobKey} — the id alone restarts at 1 every CLI run. */
  processes: Record<string, BackgroundProcessState>;
  /**
   * Epoch ms since which `processes` is complete. A shell spawned before it
   * (a resumed session's transcript) belonged to an earlier CLI run and is gone.
   */
  processesSince?: number;
}

export const EMPTY_BACKGROUND_SNAPSHOT: BackgroundJobSnapshot = { delegations: {}, processes: {} };

const DELEGATION_STARTED = "Delegation started: ";
const DELEGATION_STARTED_RE = /Delegation started: ([a-z]+-[a-z]+-[a-z]+)/;

const PROCESS_STARTED_RE = /Background process started \(id: (\d+), pid: (\d+)\)/;

export function formatDelegationStarted(id: string): string {
  return `${DELEGATION_STARTED}${id}`;
}

export function parseDelegationStartedId(text: string | undefined): string | null {
  if (!text) return null;
  return DELEGATION_STARTED_RE.exec(text)?.[1] ?? null;
}

export function formatBackgroundProcessStarted(id: number, pid: number): string {
  return `Background process started (id: ${id}, pid: ${pid})`;
}

export function parseBackgroundProcessStarted(text: string | undefined): { id: number; pid: number } | null {
  if (!text) return null;
  const m = PROCESS_STARTED_RE.exec(text);
  return m ? { id: Number(m[1]), pid: Number(m[2]) } : null;
}

/** Stable key for a background process: process ids are only unique per CLI run. */
export function processJobKey(id: number, pid: number): string {
  return `${id}:${pid}`;
}

/**
 * Told to the model with every "started" result. Without it, cheap models
 * fill the wait with `sleep 120; cat out.txt`, which keeps the turn — and the
 * user's prompt — locked for the whole job.
 */
export const BACKGROUND_WAIT_GUIDANCE =
  "Do NOT wait for it with sleep or by polling. If you have nothing else to do, end your turn now — " +
  "you will be woken automatically with the result when it finishes, and the user can keep working meanwhile.";

/** A single `sleep` at or above this many seconds while background jobs run is a poll. */
export const SLEEP_POLL_THRESHOLD_SECONDS = 20;

const SLEEP_RE = /(?:^|[;&|(]|\bdo|\bthen)\s*sleep\s+(\d+(?:\.\d+)?)(s|m|h)?\b/g;
const START_SLEEP_RE = /\bStart-Sleep\b[^;&|]*?(?:-s(?:econds)?\s+)?(\d+(?:\.\d+)?)/gi;
const TIMEOUT_RE = /(?:^|[;&|])\s*timeout\s+\/t\s+(\d+)/gi;

/**
 * Longest single sleep a shell command performs, in seconds (0 when none).
 * Recognises POSIX `sleep N[smh]`, PowerShell `Start-Sleep [-Seconds] N` and
 * cmd `timeout /t N` at the start of any command segment.
 */
export function longestSleepSeconds(command: string): number {
  let max = 0;
  for (const m of command.matchAll(SLEEP_RE)) {
    const unit = m[2] === "m" ? 60 : m[2] === "h" ? 3600 : 1;
    max = Math.max(max, Number(m[1]) * unit);
  }
  for (const m of command.matchAll(START_SLEEP_RE)) {
    // `-Milliseconds N` is not seconds — skip rather than misread it.
    if (/-m(?:illiseconds)?\s/i.test(m[0])) continue;
    max = Math.max(max, Number(m[1]));
  }
  for (const m of command.matchAll(TIMEOUT_RE)) max = Math.max(max, Number(m[1]));
  return max;
}

/** Refusal text for a foreground sleep that would only wait on background jobs. */
export function sleepPollRefusal(seconds: number): string {
  return (
    `Refused: \`sleep ${seconds}\` while background jobs are running only blocks the user — the turn stays ` +
    '"running" and they cannot send anything until it ends. ' +
    "End your turn instead: you will be woken automatically with each job's result when it finishes. " +
    "If you need a job's output right now, read it once with process_logs(id) or delegation_read(id)."
  );
}

/**
 * Auto-wake: when background jobs finish while the agent is idle, the UI starts
 * a turn with their results so the agent picks the work back up by itself.
 * On by default; `MUONROI_BACKGROUND_AUTOWAKE=0` leaves the notices in the
 * transcript for the user's next message instead.
 */
export function isBackgroundAutoWakeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.MUONROI_BACKGROUND_AUTOWAKE?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

/** Immutable key for a host-written completion notice. */
export function delegationNoticeIdentity(notice: string): string | undefined {
  const match =
    /^Background agent (?:complete|failed|cancelled): `[^`\r\n]+`\r?\njobId=([^\r\n]+)\r?\nresultVersion=([a-f0-9]{64})(?:\r?\n|$)/u.exec(
      notice,
    );
  return match ? `${match[1]}:${match[2]}` : undefined;
}

const WORKER_BLOCK_HEADER_RE = /^\[Worker messages jobId=([\w-]+) status=(\w+)\]/;
const WORKER_MESSAGE_HEADER_RE = /^\[worker-message:[^\]]+\] .*\bkind=(\w+)/;

export interface ParsedWakeNotices {
  /** A completion/failure notice, a non-running worker block, or anything unrecognised. */
  terminalOrOther: boolean;
  questionJobIds: string[];
  progressJobIds: string[];
}

/**
 * Classify a wake batch by header lines only (a message body may itself contain
 * `kind=question`). A running worker-message block is progress unless one of its
 * message headers carries a non-progress kind; everything else is "other".
 */
export function parseWakeNotices(notices: readonly string[]): ParsedWakeNotices {
  const out: ParsedWakeNotices = { terminalOrOther: false, questionJobIds: [], progressJobIds: [] };
  for (const notice of notices) {
    const lines = notice.split(/\r?\n/);
    const block = WORKER_BLOCK_HEADER_RE.exec(lines[0] ?? "");
    if (!block || block[2] !== "running") {
      out.terminalOrOther = true;
      continue;
    }
    const kinds = lines.map((line) => WORKER_MESSAGE_HEADER_RE.exec(line)?.[1]).filter((k): k is string => !!k);
    // Fail closed: a running block with no recognisable message header cannot be proven
    // progress-only. Only an explicit progress kind is deferrable; any other kind wakes.
    if (kinds.length === 0) out.terminalOrOther = true;
    else if (kinds.some((kind) => kind !== "progress")) out.questionJobIds.push(block[1]);
    else out.progressJobIds.push(block[1]);
  }
  return out;
}

/**
 * Shared on/off vocabulary for the cost-control env switches: 1/true/on/yes →
 * true, 0/false/off/no → false (case and surrounding space ignored), anything
 * else or unset → undefined so each caller applies its own default.
 */
export function parseEnvFlag(raw: string | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  return undefined;
}

/**
 * Progress-wake policy. Default `null`: a progress-only batch never wakes the
 * orchestrator (Codex model) — measured on session 63b5a05fece7, 10 progress
 * wakes cost $2.59 (18% of the orchestrator) and the 60s debounce deferred none.
 * `MUONROI_WAKE_ON_PROGRESS=1` (or true/on/yes) restores the debounced wake:
 * progress closer than the returned ms to the job's previous progress wake is
 * deferred (0 = every progress wakes), tuned by `MUONROI_PROGRESS_WAKE_DEBOUNCE_MS`.
 */
export function getProgressWakeDebounceMs(env: NodeJS.ProcessEnv = process.env): number | null {
  if (parseEnvFlag(env.MUONROI_WAKE_ON_PROGRESS) !== true) return null;
  const DEFAULT_MS = 60_000;
  const raw = env.MUONROI_PROGRESS_WAKE_DEBOUNCE_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MS;
  const n = Number(raw);
  return n >= 0 && n <= 600_000 ? n : DEFAULT_MS;
}

/**
 * Whether a batch of consumed notices should start a model turn. Questions and
 * terminal/other notices always wake. Progress never wakes when `debounceMs` is
 * null (the default policy); otherwise it wakes once per job per window. The
 * notices are already persisted, so an unwoken progress notice is simply seen on
 * the next wake or user turn. Records `nowMs` per progress job on wake.
 */
export function shouldWakeForNotices(
  notices: readonly string[],
  lastProgressWakeMs: Map<string, number>,
  nowMs: number,
  debounceMs: number | null,
): boolean {
  const parsed = parseWakeNotices(notices);
  const wake =
    parsed.terminalOrOther ||
    parsed.questionJobIds.length > 0 ||
    (debounceMs !== null &&
      (debounceMs === 0 ||
        parsed.progressJobIds.some((id) => {
          const last = lastProgressWakeMs.get(id);
          return last === undefined || nowMs - last >= debounceMs;
        })));
  if (wake) for (const id of parsed.progressJobIds) lastProgressWakeMs.set(id, nowMs);
  return wake;
}

/** The user turn that wakes the agent once background work has reported progress. */
export function buildBackgroundWakePrompt(notices: string[]): string {
  // The host has already persisted versioned completion notices as system
  // messages. The wake is a trigger and must not carry a duplicate notice.
  const wakeNotices = notices.filter((notice) => !delegationNoticeIdentity(notice));
  if (notices.some((notice) => /^\[Worker messages jobId=[\w-]+ status=running\]/.test(notice)))
    return [
      "[background worker messages]",
      ...wakeNotices,
      "",
      "A worker is still running and sent progress or a question (notices above). Handle the update or answer its exact question with delegation_send; other notices may report terminal results. Messages do not complete or accept work. When only pending work remains, end the turn so the user can keep talking.",
    ].join("\n\n");
  return [
    "[background jobs finished]",
    ...wakeNotices,
    "",
    "Background work you launched earlier has finished (notices above). Continue the task that was waiting " +
      "on it, using these results. If nothing depends on them, give the user a brief summary of the outcome.",
  ].join("\n\n");
}

/** Transcript line shown in place of the full wake prompt. */
export function backgroundWakeLabel(countOrNotices: number | readonly string[]): string {
  if (
    Array.isArray(countOrNotices) &&
    countOrNotices.some((notice) => /^\[Worker messages jobId=[\w-]+ status=running\]/.test(notice))
  )
    return "⟲ background worker update — resuming";
  const count = typeof countOrNotices === "number" ? countOrNotices : countOrNotices.length;
  return count === 1 ? "⟲ background job finished — resuming" : `⟲ ${count} background jobs finished — resuming`;
}

export interface ProviderCapacity {
  provider: string;
  concurrency?: number;
  requestsPerMinute?: number;
  tokensPerMinute?: number;
  /** Agents that will be calling this provider: the main agent plus running background agents. */
  agents: number;
}

/**
 * Note appended to a delegation's "started" result once the agents sharing a
 * provider reach its concurrency limit. Calls past the limit are queued by the
 * machine-wide ledger (no 429), so extra agents make the fan-out SLOWER, not
 * faster — the agent needs to know that to size its next fan-out. Null below
 * the limit, so the common case costs no tokens.
 */
export function providerCapacityNote(c: ProviderCapacity): string | null {
  if (!c.concurrency || c.agents < c.concurrency) return null;
  const limits = [
    `${c.concurrency} concurrent requests`,
    c.requestsPerMinute ? `${c.requestsPerMinute} requests/min` : null,
    c.tokensPerMinute ? `${c.tokensPerMinute.toLocaleString("en-US")} tokens/min` : null,
  ]
    .filter(Boolean)
    .join(" / ");
  return (
    `Capacity: ${c.agents} agents (you + ${c.agents - 1} background) now share the ${c.provider} account limit of ${limits}. ` +
    "Requests past the limit wait for a free slot (paced, no 429), so more agents than that run slower, not faster. " +
    "Do not launch more until some finish; prefer fewer, broader delegations."
  );
}

/**
 * Parallel background agents allowed for a provider whose catalog/account
 * declares no concurrency. A policy number, not a claim about any provider:
 * every provider rate-limits, and an undeclared limit is not an absent one.
 */
export const UNDECLARED_MAX_PARALLEL_AGENTS = 3;

/**
 * How many background agents may run at once against one provider account.
 * One concurrency slot is left for the main agent itself. Override with
 * `MUONROI_MAX_PARALLEL_DELEGATIONS` (a positive integer).
 *
 * The SAME number is told to the agent (system-prompt rule) and enforced by the
 * CLI (delegation start refuses past it), so the rule and the guard never
 * disagree.
 */
export function maxParallelBackgroundAgents(
  concurrency: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = Number(env.MUONROI_MAX_PARALLEL_DELEGATIONS);
  if (Number.isInteger(override) && override > 0) return override;
  if (concurrency && concurrency > 0) return Math.max(1, concurrency - 1);
  return UNDECLARED_MAX_PARALLEL_AGENTS;
}

/** Refusal for a delegation launched past {@link maxParallelBackgroundAgents}. */
export function parallelLimitRefusal(provider: string, running: number, max: number): string {
  return (
    `Refused: ${running} background agents are already running on the ${provider} account and the limit is ${max} ` +
    "at once (they share one rate-limit budget with you; more in parallel only produces 429 rate-limit errors). " +
    "End your turn or do other work — you will be woken as each finishes — then launch the next one."
  );
}

export interface RateLimitRuleInput {
  provider: string;
  concurrency?: number;
  requestsPerMinute?: number;
  tokensPerMinute?: number;
  maxParallelAgents: number;
}

/**
 * The agent-facing half of rate-limit handling, appended to the main agent's
 * system prompt for EVERY provider (the CLI half is the machine-wide ledger +
 * retry + the parallel-agent guard). Numbers come from the catalog/account
 * settings; an undeclared limit is stated as such, never as "unlimited".
 */
export function buildRateLimitRule(r: RateLimitRuleInput): string {
  const limits = [
    r.concurrency ? `${r.concurrency} concurrent requests` : null,
    r.requestsPerMinute ? `${r.requestsPerMinute} requests/min` : null,
    r.tokensPerMinute ? `${r.tokensPerMinute.toLocaleString("en-US")} tokens/min` : null,
  ].filter(Boolean);
  const declared = limits.length > 0 ? limits.join(", ") : "not published — treat it as limited";
  return [
    "",
    "PROVIDER RATE LIMITS (one account budget shared by you AND every sub-agent / background agent):",
    `- ${r.provider} account limit: ${declared}.`,
    `- Run at most ${r.maxParallelAgents} background agents at once; the CLI refuses more. Launch in batches of at most ${r.maxParallelAgents} and wait for completion notices before the next batch.`,
    "- Every agent's prompt and context count against tokens/min. Keep delegation prompts focused; a large main context alone can exhaust the budget, so compact before fanning out.",
    "- The CLI paces calls and retries rate-limit (429) errors with backoff. A 429 after retries means the call remained rate-limited within the local retry window; it does not prove exhausted account credit or identify whether concurrency, RPM, TPM or a plan-specific limit was reached. Retain the provider status, trace ID and retry headers when available; report an unknown cause when the provider does not identify the counter. Still do NOT respawn at once or launch probe agents to test availability — reduce parallelism, end your turn and retry after the indicated wait.",
  ].join("\n");
}
