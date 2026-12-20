/**
 * One job: pick the model an internal task runs on — sub-agent dispatch (explore / general /
 * verify) honours the project's model or sub-agent pin, compaction never does. Moved from
 * orchestrator.ts (Agent split phase 4); the declared substitution is `this.modelId` /
 * `this.providerId` -> the `modelId` / `providerId` parameters.
 */

import { getModelInfo } from "../models/registry.js";
import type { ProviderId } from "../providers/types.js";
import { getProjectSubAgentModel, isModelPinnedByProject } from "../utils/settings";
import { type ModelTaskKind, resolveModelForTask } from "./sub-agent-model-tier.js";

export function resolveTaskModel(task: ModelTaskKind, modelId: string, providerId: ProviderId): string {
  const parentTier = getModelInfo(modelId)?.tier;
  // Round 2 (G3 HIGH) / round 3 (MEDIUM correction): a project model pin
  // holds for automatic task-model resolution through this SHARED
  // resolver — see `resolveModelForTask`'s `opts.pinned` doc comment in
  // sub-agent-model-tier.ts — but NOT for `task === "compact"`.
  // Round 2 applied the pin unconditionally here, which pinned
  // compaction too: compaction is deliberately on its own cheap tier
  // table (`TASK_TIER_PREFS.compact = ["fast","balanced"]`) precisely so
  // a session summarization pass never rides the expensive pinned model —
  // the pin exists to keep JUDGEMENT turns (the sub-agent dispatch this
  // resolver otherwise serves: explore/general/verify) on the pinned
  // model, not to make every internal housekeeping call as expensive as
  // the orchestrator's own turns. `task !== "compact"` is the only
  // exclusion needed: stream-runner.ts's sub-agent dispatch never passes
  // "compact" (that task kind is only ever requested by
  // `_resolveCompactModel` below), so this one condition fully separates
  // "delegated sub-agent/sub-session dispatch" (pinned) from
  // "compaction" (never pinned) without threading a second parameter
  // through the DI interface.
  //
  // Round 9 (HR8, owner correction to round 2's G3): making sub-agent
  // dispatch inherit the main session's `model` pin unconditionally was
  // the owner's own mistake to fix, not a bug in the pin mechanism itself
  // — the owner's framework wants the orchestrator tier (main session) and
  // worker tier (sub-agents/sub-sessions) to be able to run DIFFERENT
  // models. `subAgentModel`, when set, is what delegated (non-"compact")
  // dispatch pins to INSTEAD of `modelId` — same "pinned" bypass of
  // tier resolution, just aimed at a different model string. Unset means
  // exactly today's behaviour (falls through to `modelId` +
  // `isModelPinnedByProject()`, unchanged).
  const subAgentModel = task !== "compact" ? getProjectSubAgentModel() : undefined;
  return resolveModelForTask(task, providerId, subAgentModel ?? modelId, undefined, {
    parentTier,
    pinned: task !== "compact" && (subAgentModel !== undefined || isModelPinnedByProject()),
  });
}
