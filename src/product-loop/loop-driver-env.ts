/**
 * What every runLoopDriver stage shares: the run inputs fixed by setup
 * (`LoopDriverEnv`), the state more than one stage writes (`LoopDriverState`),
 * and the outcome a stage hands back to the state machine (`StepOutcome`).
 */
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
