/**
 * The shape of a `/ideal` run: its flags, its options, its result, and the
 * `RunIdSink` every driver publishes the run id and sprint count to.
 *
 * One job: the types the product-loop modules share. No behaviour lives here.
 */
import type { CouncilLLM, PreflightResponder, QuestionResponder } from "../council/types.js";
import type { StreamChunk, VerifyRecipe } from "../types/index.js";
import type { DriverResult } from "./loop-driver.js";
import type { RoleSlot } from "./types.js";

export interface ProductLoopFlags {
  /** @deprecated Ignored — `/ideal` has no spend cap (user decision). Still accepted so callers type-check. */
  maxCost?: number;
  /** Sprint ceiling only when the user typed `--max-sprints N`; absent = none. */
  maxSprints?: number;
  doneThreshold: number;
  stack?: string;
  /** P2.7: when true, always run full council debate even for low-complexity ideas. */
  forceCouncil?: boolean;
  /** @deprecated Ignored — `/ideal` has no token budget (user decision). */
  budgetTokens?: number;
}

export interface ProductLoopOptions {
  /** Required for `start` — the user's idea. Ignored for other subcommands. */
  idea?: string;
  /** Required for resume/abort/ship/status<runId>. */
  runId?: string;
  /** Subcommand selector. Default = start. */
  subcommand?: "start" | "status" | "resume" | "abort" | "ship" | "review";

  flowDir: string;
  /** Session model id from the orchestrator (this.modelId). Used to resolve real council models. */
  sessionModelId: string;
  llm: CouncilLLM;
  flags: ProductLoopFlags;
  respondToQuestion: QuestionResponder;
  respondToPreflight: PreflightResponder;

  /** Optional bridges; sprint-runner uses them when present. */
  cwd?: string;
  processMessageFn?: (message: string) => AsyncGenerator<StreamChunk, void, unknown>;
  /** Isolated bounded task-runner bridge — see DriverContext.runIsolatedTask. */
  runIsolatedTask?: (
    request: import("../types/index.js").TaskRequest,
    opts?: { abortSignal?: AbortSignal; onActivity?: (detail: string) => void },
  ) => Promise<import("../types/index.js").ToolResult>;
  detectVerifyRecipe?: () => Promise<VerifyRecipe | null>;
  /** Test hook: pre-resolved role assignments so the harness can pin model ids. */
  roleAssignments?: Map<RoleSlot, { modelId: string; provider: string; tier?: string }>;
  /** P5: when true, skip cross-run workspace memory injection. */
  skipPriorContext?: boolean;
  /**
   * Feature A — conversation handoff into /ideal. Optional recent-chat summary
   * (from `orchestrator._buildRecentTurnsSummary`) captured when the user ran
   * `/ideal <vague reference>` after discussing a topic. Threaded into the
   * DriverContext so loop-driver can prepend it to its conversationContext.
   * Does NOT overwrite `idea` — the idea stays the user's literal text.
   */
  conversationContext?: string;
  /**
   * Mode C — explicit override. When "maintain", runProductLoop dispatches to
   * runMaintain (single-task PR flow). When "new", forces Mode A (greenfield)
   * even if cwd has a verify recipe. When undefined, auto-detect (verify
   * recipe present + cwd looks like an existing project → Mode C).
   * See .planning/MAINTAIN-MODE.md.
   */
  mode?: "maintain" | "new";
  /** Mode C — opt-in: run `gh pr create` after PR is built. Default false (print to stdout + write to .planning/runs/<runId>/pr.md). */
  ghPr?: boolean;
  /**
   * P2.6: Complexity decision from PIL Layer 1. When "low" and forceCouncil is
   * not set, the dispatcher routes to runHotPath (single sprint, no council debate).
   */
  complexity?: "low" | "medium" | "high";
  /**
   * LLM-decided clarity signal (PIL Layer 1 `needsClarification`). When true the
   * request is UNDERSPECIFIED — the model judged it lacks information it would
   * need to proceed without guessing. It earns the interview/Council path even
   * on an existing repo where a well-specified `standard` task would hot-path.
   * Agent-first replacement for the regex sufficiency scorer: only `quick`
   * (complexity=low) tasks still hot-path when underspecified — a trivial ask is
   * not worth an interview no matter how terse.
   */
  needsClarification?: boolean;
  /**
   * Sufficiency gaps from PIL Layer 1. When non-empty, the dispatcher forces
   * the Council path regardless of complexity — vague prompts MUST go through
   * AskCard discovery before any scaffolding. Each entry seeds a discovery
   * question category (scope/target/intent).
   */
  sufficiencyMissing?: readonly import("../pil/layer1-intent.js").SufficiencyMissing[];
  /**
   * Chat session id (sessions.id) — required for interaction_logs telemetry
   * inserts to satisfy the FK constraint. The /ideal runId is NOT a valid
   * sessions.id; passing runId there silently fails FK on STRICT bun:sqlite.
   */
  sessionId?: string;
  /** S4 — see `DriverContext.abortSignal` (product-loop/types.ts). Forwarded through to every DriverContext the drivers build. */
  abortSignal?: AbortSignal;
}

export interface ProductLoopResult extends DriverResult {
  /** Number of sprints actually executed (≥ 0). */
  sprintsRun?: number;
  /** Whether the run reached the shipped state (Cond #5 passed). */
  shipped?: boolean;
}

/**
 * Mutable holder for the run id, so `runProductLoop`'s terminal event can name
 * the run on exits that never produce a `ProductLoopResult` (an exception
 * escaping, or the consumer tearing the generator down). `runId: ""` means the
 * id was genuinely never observed — it is never back-filled with a guess.
 *
 * `sprintsRun` rides here for exactly the same reason: those two exits have no
 * result to read a count from, and both used to report a hardcoded 0. It counts
 * sprints STARTED, which is what the `sprint_stage` rows record — a sprint that
 * died mid-implementation has to appear in its own post-mortem, and run
 * mtv9v1xu7615 is precisely a run whose LAST sprint is the one that failed.
 */
export type RunIdSink = { runId: string; sprintsRun: number };
