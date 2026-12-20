/**
 * One job: declare the option types of the Agent's streaming entry points — processMessage,
 * runCouncilV2, runProductLoopV1 — once, so the Agent, council-flows.ts and the user-turn
 * modules share them instead of mirroring them. Types only. Moved from orchestrator.ts
 * (Agent split phase 4), docs verbatim.
 */

import type { ModelMessage } from "ai";
import type { RunCouncilOptions } from "../council/index.js";
import type { CouncilToolEvidenceSink } from "../council/types.js";
import type { ProcessMessageObserver } from "./agent-options";

/** `Agent.runCouncilV2`'s options. */
export interface RunCouncilV2Options {
  skipClarification?: boolean;
  infrastructure?: boolean;
  observer?: ProcessMessageObserver;
  userModelMessage?: ModelMessage;
  /**
   * Agent-convened run — forwarded into `RunCouncilOptions
   * .suppressPreDebateCards`: no human is at the composer, so the launch
   * card, the preflight approval and the mid-debate escalation card are all
   * suppressed rather than left to hang the tool call.
   */
  suppressPreDebateCards?: boolean;
  /**
   * Forwarded into `RunCouncilOptions.suppressPostDebate`: the CLI must not
   * hardcode what happens after the debate — the calling agent decides.
   * Set only by `convene_council` and the `runDebate` builtin. Both the
   * `/council` slash dispatch and auto-council leave it false so the
   * post-debate surface (and the planner/plan-review/post-plan-card path
   * behind it) actually runs (C2, 2026-08-06).
   */
  suppressPostDebate?: boolean;
  /** Detached advice jobs return synthesis to main and never start a follow-up work turn. */
  returnOnly?: boolean;
  /**
   * Gate A — caller-threaded out-of-repo ("external") scope, forwarded into
   * runCouncil's `RunCouncilOptions.externalTopic`. Set by the auto-council
   * caller (tool-engine) from the main turn's already-classified
   * `pilCtx.scopeKind` so runCouncil doesn't need a second self-classify
   * round-trip. Undefined falls through to runCouncil's own self-classify.
   */
  externalTopic?: boolean;
  /** Model-convened council must not reintroduce a foreground PIL wait. */
  skipPil?: boolean;
  /** Caller-owned final output format, independent of spec inference. */
  synthesisOutputContract?: string;
  /** R35 — explicit output language for a contract council (see council/contract-language.ts). */
  outputLanguage?: string;
  /** R35 — "fixed" marks a workflow contract council (RunCouncilOptions.languagePolicy). */
  languagePolicy?: "fixed";
  /** F6 — the plan author's model; RunCouncilOptions.planAuthorModelId keeps the critic stance off it. */
  planAuthorModelId?: string;
  /** Host collector for actually completed council tool calls. */
  onCouncilToolResult?: CouncilToolEvidenceSink;
  onCouncilRecord?: RunCouncilOptions["onCouncilRecord"];
  /** Cancellation of the SDK tool that owns a nested council. */
  abortSignal?: AbortSignal;
}

/** `Agent.runProductLoopV1`'s payload. */
export interface ProductLoopPayload {
  subcommand: "start" | "status" | "resume" | "abort" | "ship" | "review";
  idea?: string;
  runId?: string;
  flags: {
    /** @deprecated Ignored — `/ideal` has no spend cap. */
    maxCost?: number;
    /** Sprint ceiling only when the user typed `--max-sprints N`; absent = none. */
    maxSprints?: number;
    doneThreshold: number;
    /** @deprecated Ignored — `/ideal` has no token budget. */
    budgetTokens?: number;
    stack?: string;
    noCustomerDebate?: boolean;
    noPriorContext?: boolean;
    forceCouncil?: boolean;
    mode?: "maintain" | "new";
    ghPr?: boolean;
  };
}

/** `Agent.runProductLoopV1`'s options. */
export interface ProductLoopOptions {
  observer?: ProcessMessageObserver;
  userModelMessage?: ModelMessage;
}

/** `Agent.processMessage`'s images. */
export type TurnImages = Array<{ path: string; mediaType: string; base64: string }>;

/** `Agent.processMessage`'s turn options. */
export interface ProcessMessageTurnOptions {
  /** Host-started and hidden from the transcript (background wake). */
  internalActivity?: boolean;
  /** Host-started `/ideal` autopilot turn: visible in the transcript, not the user's. */
  autopilotContinuation?: boolean;
  /** `/ideal start|resume` itself: the user's turn, which owns the autopilot it just armed. */
  idealAutopilotOwner?: boolean;
}
