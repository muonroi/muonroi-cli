// One job: the per-council inputs every CouncilLLM call reads — tool host (bash + mode),
// session and prompt-cache identity, the stats sink, the tool-evidence sink, and the
// billing closure createCouncilLLM builds over sessionId + stats.
import type { BashTool } from "../tools/bash.js";
import type { AgentMode } from "../types/index.js";
import type { CouncilStats, CouncilToolEvidenceSink } from "./types.js";

export interface CouncilCallContext {
  bash: BashTool;
  mode: AgentMode;
  /** Usage rows, interaction logs, model blocklist scope; undefined for a detached council. */
  sessionId: string | undefined;
  stats: CouncilStats;
  onToolResult: CouncilToolEvidenceSink | undefined;
  /** Prompt-cache seed identity only (see createCouncilLLM's parameter doc). */
  cacheSessionId: string | undefined;
  /** One paid call: the session usage row (when there is a session) + the per-council cost record. */
  billCouncilCall: (
    phase: string,
    modelId: string,
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
  ) => void;
}
