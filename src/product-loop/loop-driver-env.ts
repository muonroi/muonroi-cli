/**
 * What every runLoopDriver stage shares: the run inputs fixed by setup
 * (`LoopDriverEnv`), the state more than one stage writes (`LoopDriverState`),
 * the outcome a stage hands back to the state machine (`StepOutcome`), and the
 * audit-row writer every stage logs through (`logLoopEvent`).
 */
import { logRunInteraction } from "../council/interaction-sink.js";
import type { resolveParticipants } from "../council/leader.js";
import type { ClarifiedSpec, CouncilPanelTierDecision } from "../council/types.js";
import type { DriverContext, DriverResult } from "./types.js";

/** Read-only for the whole run once setup has resolved the leader and the roster. */
export interface LoopDriverEnv {
  ctx: DriverContext;
  /** `<flowDir>/runs/<runId>` */
  runDir: string;
  leaderModelId: string;
  /** The council roster after the member tier policy. */
  councilParticipants: Awaited<ReturnType<typeof resolveParticipants>>;
}

/** Written by more than one stage; one object shared by reference. */
export interface LoopDriverState {
  /** Resume (debate inputs), gather, and the undebated gate's narrow. */
  clarifiedSpec: ClarifiedSpec | undefined;
  /** Resume, discover, research project context and BB context. */
  conversationContext: string;
  /** Setup's member tier policy, extended by the Researcher web reroute. */
  panelTierPolicy: CouncilPanelTierDecision | undefined;
}

export function createLoopDriverState(): LoopDriverState {
  return { clarifiedSpec: undefined, conversationContext: "", panelTierPolicy: undefined };
}

/** A stage either hands the machine its outputs (`next`) or ends the run (`end`). */
export type StepOutcome<T extends object = Record<never, never>> =
  | ({ kind: "next" } & T)
  | { kind: "end"; result: DriverResult };

/**
 * Best-effort interaction_logs writer for the loop-driver. Logs and continues on
 * failure so a broken DB never blocks the FSM. Rows go through `logRunInteraction`:
 * with a real chat `ctx.sessionId` they land in interaction_logs; without one (the
 * run id has no sessions row, so it is never a valid FK) they go to the sessionless
 * JSONL sink tagged with `runId`. `cols` carries fields that belong in real
 * columns rather than metadata_json.
 */
export function logLoopEvent(
  ctx: DriverContext,
  subtype: string,
  data: Record<string, unknown>,
  cols?: { model?: string; durationMs?: number },
): void {
  try {
    const sid = { sessionId: ctx.sessionId, runId: ctx.runId };
    // Stamp runId on every row so multi-run sessions can be demuxed during
    // forensics — previously only route_decision carried this field. Caller
    // overrides win if the payload already contained a runId.
    const enriched = "runId" in data ? data : { ...data, runId: ctx.runId };
    // `cols` promotes fields out of metadata_json into real columns so they are
    // aggregatable in SQL. Without it every council_message row landed with
    // duration_ms NULL, leaving `debate_complete` (the whole debate) as the only
    // timed row — an aggregate that cannot name which speaker was slow.
    logRunInteraction(sid, "council", {
      eventSubtype: subtype,
      data: enriched,
      ...(cols?.model ? { model: cols.model } : {}),
      ...(typeof cols?.durationMs === "number" ? { durationMs: cols.durationMs } : {}),
    });
  } catch (err) {
    // Audit trail only — never block the FSM. Logged so a broken DB surfaces
    // instead of silently emptying the forensics table. (No-Silent-Catch.)
    console.error(
      `[loop-driver] logLoopEvent failed for subtype "${subtype}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
