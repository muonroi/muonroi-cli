// One job: assemble a user turn's system prompts — the first-call prompt and
// the slimmer tool-turn prompt, each with browser guidance (only when the
// message needs it), the PIL suffix, model constraints and the rate-limit
// rule — consume the one-shot resume digest, and resolve the turn's model
// runtime. Moved from MessageProcessor.run (message-processor.ts) unchanged.

import { applyPilSuffix, getResponseToolSet } from "../pil/index.js";
import type { PipelineContext } from "../pil/types.js";
import { getVisionGuidanceForTextOnly } from "../providers/mcp-vision-bridge.js";
import { resolveModelRuntime } from "../providers/runtime.js";
import { loadValidSubAgents } from "../utils/settings";
import { applyModelConstraints, applyRateLimitRule, buildSystemPromptParts } from "./prompts";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";

/** Everything the tool engine reads about the turn's prompts and model runtime. */
export interface TurnSystemPrompts {
  readonly subagents: ReturnType<typeof loadValidSubAgents>;
  readonly _pilResponseTools: ReturnType<typeof getResponseToolSet>;
  readonly _hasResponseTools: boolean;
  readonly systemParts: ReturnType<typeof buildSystemPromptParts>;
  readonly toolTurnParts: ReturnType<typeof buildSystemPromptParts>;
  readonly playwrightGuidance: string;
  readonly system: string;
  readonly toolTurnSystem: string;
  readonly runtime: ReturnType<typeof resolveModelRuntime>;
  readonly modelInfo: ReturnType<typeof resolveModelRuntime>["modelInfo"];
}

/** Build both system prompts for the routed model and resolve its runtime. */
export function buildTurnSystemPrompts(
  deps: MessageProcessorDeps,
  pilCtx: PipelineContext,
  isChitchat: boolean,
  turnModelId: string,
  userMessage: string,
): TurnSystemPrompts {
  const subagents = loadValidSubAgents();
  const _pilResponseTools = getResponseToolSet(pilCtx, deps.providerId);
  const _hasResponseTools = Object.keys(_pilResponseTools).length > 0;
  const systemParts = buildSystemPromptParts(
    deps.bash.getCwd(),
    deps.mode,
    deps.bash.getSandboxMode(),
    deps.getPlanContext(),
    subagents,
    deps.bash.getSandboxSettings(),
    deps.providerId,
    deps.getResumeDigest(),
    { chitchat: isChitchat, permissionMode: deps.permissionMode, executionRole: deps.executionRole },
  );
  // F3c — tool-turn system prompt: same context, but skips native-capabilities
  // and skills sections (~4K tokens) that the model already saw on the first
  // call.  The orchestrator switches to this on the 2nd+ streamText invocation.
  const toolTurnParts = buildSystemPromptParts(
    deps.bash.getCwd(),
    deps.mode,
    deps.bash.getSandboxMode(),
    deps.getPlanContext(),
    subagents,
    deps.bash.getSandboxSettings(),
    deps.providerId,
    deps.getResumeDigest(),
    {
      chitchat: isChitchat,
      toolTurn: true,
      permissionMode: deps.permissionMode,
      executionRole: deps.executionRole,
    },
  );
  if (deps.getResumeDigest()) deps.setResumeDigest(null);
  // Skip vision/playwright guidance unless the user's message has a URL
  // or browser/screenshot vocabulary. ~400 tokens of routing hints
  // the model only needs when it might call a browser MCP.
  const _browserGuidanceNeeded =
    /https?:\/\/\S+|\b(screenshot|browser|playwright|chrome|figma|canva|render|webpage|website|url|hyperlink|navigate|click|scrape)\b/i.test(
      userMessage,
    );
  const playwrightGuidance = isChitchat || !_browserGuidanceNeeded ? "" : getVisionGuidanceForTextOnly(turnModelId);
  // Rate-limit rule: the agent-facing half of 429 handling (the CLI half is
  // the ledger, retry and parallel-agent guard). Chitchat spawns nothing.
  const withRateRule = (s: string) => (isChitchat ? s : applyRateLimitRule(s, turnModelId));
  const system = withRateRule(
    applyModelConstraints(
      applyPilSuffix(
        `${systemParts.staticPrefix}${playwrightGuidance}${systemParts.dynamicSuffix}`,
        pilCtx,
        _hasResponseTools,
      ),
      turnModelId,
    ),
  );
  // Tool-turn system: same template as system but with toolTurn-prefix
  const toolTurnSystem = withRateRule(
    applyModelConstraints(
      applyPilSuffix(
        `${toolTurnParts.staticPrefix}${playwrightGuidance}${toolTurnParts.dynamicSuffix}`,
        pilCtx,
        _hasResponseTools,
      ),
      turnModelId,
    ),
  );
  const runtime = resolveModelRuntime(turnModelId, {
    stage: "main",
    sessionId: deps.session?.id,
    reasoningEffort: deps.reasoningEffort,
  });
  const modelInfo = runtime.modelInfo;
  return {
    subagents,
    _pilResponseTools,
    _hasResponseTools,
    systemParts,
    toolTurnParts,
    playwrightGuidance,
    system,
    toolTurnSystem,
    runtime,
    modelInfo,
  };
}
