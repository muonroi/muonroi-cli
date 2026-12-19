// One job: declare the shared input every pre-stream phase of a user turn
// reads (types only). Phases take the LIVE deps — `deps.messages` is a view of
// the conversation and the vision proxy rewrites it via `deps.setMessages` —
// never a cached messages array.

import type { PipelineStep } from "../state/turn-trace.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";

/** What every pre-stream phase reads: the live deps, the turn's signal, the breadcrumb session. */
export interface TurnEnv {
  readonly deps: MessageProcessorDeps;
  readonly signal: AbortSignal;
  /** The session that OWNS the turn's pre-stream breadcrumbs (see preStreamPhase). */
  readonly sessionIdForBreadcrumbs: string | undefined;
}

/** TurnEnv plus the debug pipeline trace (phases J, K and U push steps into it). */
export interface PrepEnv extends TurnEnv {
  readonly debug: { readonly on: boolean; readonly steps: PipelineStep[] };
}
