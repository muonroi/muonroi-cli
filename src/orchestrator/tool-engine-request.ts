// Request assembly of one executeToolEngine streamText call (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): providerOptions,
// the system prompt (cheap-model steering, MCP roster, orchestrator contract,
// cache-prefix split) and the message history (enriched user message,
// request-history replay, capability sanitizing, fold, prompt caching).
// Moved verbatim from tool-engine.ts. The prompt measurer stays in
// tool-engine.ts: its closure reads `_topCallId` and `historyReplay`, which are
// declared after it. Must not import tool-engine.ts or message-processor.ts.
import type { ToolSet } from "ai";
import { getModelInfo } from "../models/registry.js";
import {
  cheapModelShellLine,
  injectCheapModelPlaybook,
  injectCheapModelShellDirective,
  shouldInjectCheapModelPlaybook,
} from "../pil/cheap-model-playbook.js";
import { injectCheapModelWorkbook, shouldInjectCheapModelWorkbook } from "../pil/cheap-model-workbooks.js";
import { taskTypeToReasoningEffort } from "../pil/task-tier-map.js";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import { buildTurnProviderOptions } from "../providers/runtime.js";
import { wireDebug } from "../providers/wire-debug.js";
import { resolveShell } from "../utils/shell.js";
import { foldDynamicTailIntoUserMessage, splitFrontAndDynamicTail } from "./cache-prefix.js";
import { getCompactionFocus } from "./compact-request.js";
import { withOrchestratorContract } from "./orchestration-policy.js";
import { buildMcpCapabilityBlock } from "./prompts";
import { applyAnthropicPromptCaching } from "./subagent-compactor.js";
import { foldMidConversationSystemMessages } from "./system-message-fold.js";
import type { TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { TurnState } from "./tool-engine-state.js";

/** providerOptions for this streamText call (capability layer + PIL thinking budget). */
export function buildRequestProviderOptions(
  turn: TurnState,
  cx: {
    deps: MessageProcessorDeps;
    pilCtx: ToolEngineArgs["pilCtx"];
  },
) {
  const { deps, pilCtx } = cx;
  // G3: providerOptions assembly is owned by the capability layer
  // (src/providers/capabilities.ts). buildTurnProviderOptions feeds
  // sessionId in so openai.promptCacheKey is derived per turn.
  // The task-type-driven anthropic.thinking budget override stays
  // here because it depends on PIL task context, not provider quirks.
  // biome-ignore lint/suspicious/noExplicitAny: matches RuntimeResult.providerOptions shape (any) used downstream
  const baseProviderOpts: any = buildTurnProviderOptions(turn.runtime, { sessionId: deps.session?.id }) ?? {};
  const providerOpts =
    deps.executionRole !== "orchestrator" &&
    turn.runtime.modelInfo?.reasoning &&
    turn.runtime.modelInfo?.provider === "anthropic"
      ? {
          ...baseProviderOpts,
          anthropic: {
            ...(baseProviderOpts.anthropic ?? {}),
            thinking: {
              type: "enabled" as const,
              budgetTokens:
                taskTypeToReasoningEffort(pilCtx.taskType) === "high"
                  ? 32_768
                  : taskTypeToReasoningEffort(pilCtx.taskType) === "medium"
                    ? 8_192
                    : 2_048,
            },
          },
        }
      : baseProviderOpts;
  // Use catalog's thinkingType field instead of regex matching.
  // providerOpts is loosely typed (Record<string, unknown>) after the
  // g1 capability refactor — narrow with a local typed view.
  const thinkingModelInfo = getModelInfo(turn.runtime.modelId);
  const providerOptsAnyView = providerOpts as {
    anthropic?: { thinking?: { type?: string } };
  };
  if (providerOptsAnyView.anthropic?.thinking?.type === "enabled" && thinkingModelInfo?.thinkingType === "adaptive") {
    providerOptsAnyView.anthropic.thinking = { type: "adaptive" as unknown as "enabled" };
  }
  return { providerOpts };
}

/** The system prompt sent with this streamText call, and the parts later steps read. */
export function assembleRequestSystem(
  turn: TurnState,
  cx: {
    args: ToolEngineArgs;
    deps: MessageProcessorDeps;
    pilCtx: ToolEngineArgs["pilCtx"];
    system: ToolEngineArgs["system"];
    systemParts: ToolEngineArgs["systemParts"];
    toolTurnSystem: ToolEngineArgs["toolTurnSystem"];
    tools: ToolSet;
    userModelMessage: ToolEngineArgs["userModelMessage"];
  },
) {
  const { args, deps, pilCtx, system, systemParts, toolTurnSystem, tools, userModelMessage } = cx;
  // Tier-aware behavioural suffix. Cheap models (DeepSeek V4 Flash etc.)
  // ignore well-worded tool descriptions but DO adopt instructions when
  // surfaced in the system prompt. Smart models don't need this — gated
  // by `modelInfo.tier === "fast"`. See cheap-model-playbook.ts for
  // motivation + escape hatch (MUONROI_DISABLE_CHEAP_MODEL_PLAYBOOK=1).
  // Fast-tier steering, front-loaded for primacy: task convergence
  // workbook (anti-ramble — cuts tool-call count, the dominant
  // cheap-model cost) layered UNDER the tool-use playbook so the
  // CRITICAL tool rules stay at the very front. Both fixed per turn, so
  // they stay inside the cached prefix.
  // F3c — tool-turn: use reduced system prompt (skip
  // native-capabilities + skills already shown in first call).
  const activeSystem = turn.llmCallsThisTurn > 0 && toolTurnSystem ? toolTurnSystem : system;
  const activeParts = turn.llmCallsThisTurn > 0 && toolTurnSystem ? (args.toolTurnParts ?? systemParts) : systemParts;
  const systemWithWorkbook =
    deps.executionRole !== "orchestrator" && shouldInjectCheapModelWorkbook(turn.runtime.modelInfo)
      ? injectCheapModelWorkbook(activeSystem, pilCtx.taskType)
      : activeSystem;
  const systemWithPlaybook =
    deps.executionRole !== "orchestrator" && shouldInjectCheapModelPlaybook(turn.runtime.modelInfo)
      ? injectCheapModelPlaybook(systemWithWorkbook)
      : systemWithWorkbook;
  // A2: front-load a one-line shell/env directive for fast-tier models.
  // The authoritative ENVIRONMENT block already states OS/shell/cwd in
  // the prompt body, but budget models underweight non-front-loaded
  // rules — so echo the correct-syntax line at the very front. Derived
  // from resolveShell({}) (same source as buildEnvironmentBlock) so it
  // is always accurate to the actual shell the bash tool will spawn.
  // Gated to fast tier, so the claude branch below still sees `system`.
  const systemWithShell =
    deps.executionRole !== "orchestrator" && shouldInjectCheapModelPlaybook(turn.runtime.modelInfo)
      ? injectCheapModelShellDirective(systemWithPlaybook, cheapModelShellLine(resolveShell({}).kind, process.platform))
      : systemWithPlaybook;

  // Append the LIVE MCP tool roster so the agent calls connected MCP
  // tools by their exact mcp_<server>__<tool> name instead of shelling
  // out (session f6f7881a5fae). Built from the FINAL toolset for this
  // iteration (post smart-filter + fs-dedup), so it never names a tool
  // the model can't actually call. Dynamic per turn → must live OUTSIDE
  // the cached staticPrefix; for claude it lands in the second
  // (non-cached) system message via the slice below.
  const mcpCapabilityBlock = buildMcpCapabilityBlock(Object.keys(tools));
  const capabilitySystem = mcpCapabilityBlock ? `${systemWithShell}${mcpCapabilityBlock}` : systemWithShell;
  // The static prefix already carries the contract on non-chitchat
  // orchestrator turns; appending it again re-sent ~10k chars per call
  // (sessions 4edc02516a92 / 8a5bd89c2be0, systemContractChars=10104).
  const systemWithCaps = withOrchestratorContract(capabilitySystem, deps.executionRole);

  // Task 3 — non-Claude prompt-cache prefix stability. On non-Claude the
  // system is a single string; per-turn-dynamic content (dynamicSuffix +
  // PIL suffix + MCP roster) that sits AFTER the byte-stable staticPrefix
  // but BEFORE the conversation shifts the cached prefix and nukes the
  // cache on PIL-active turns (session 47a774d272da: pil_active=1 ⟺
  // cache_read=0). We keep the front byte-stable and relocate the dynamic
  // tail into the trailing user message (variant b) — NOT a mid-conversation
  // system-role message, which OpenAI-compatible providers (DeepSeek/GLM)
  // do not reliably accept. Claude keeps its untouched two-block split.
  const _isClaudeModel = turn.runtime.modelId.startsWith("claude");
  const { front: _nonClaudeFront, dynamicTail: _nonClaudeDynamicTail } = _isClaudeModel
    ? { front: systemWithCaps, dynamicTail: "" }
    : splitFrontAndDynamicTail({
        modelId: turn.runtime.modelId,
        systemWithCaps,
        staticPrefix: activeParts.staticPrefix,
      });
  // Only relocate when the enriched user message is actually present to
  // receive the tail; otherwise fall back to the original single string so
  // no instruction content is dropped.
  const _willFoldDynamicTail =
    !_isClaudeModel &&
    _nonClaudeDynamicTail.trim().length > 0 &&
    (deps.messages as unknown[]).includes(userModelMessage);

  if (process.env.MUONROI_DEBUG_CACHE_PREFIX === "1") {
    try {
      console.error(
        `[cache-prefix] model=${turn.runtime.modelId} staticPrefixLen=${activeParts.staticPrefix.length} ` +
          `frontLen=${_nonClaudeFront.length} dynTailLen=${_nonClaudeDynamicTail.length} ` +
          `fold=${_willFoldDynamicTail} msgCount=${(deps.messages as unknown[]).length}`,
      );
    } catch (err) {
      console.error(`[cache-prefix] log failed: ${(err as Error)?.message}`);
    }
  }

  const systemForModel = _isClaudeModel
    ? [
        {
          role: "system" as const,
          content: activeParts.staticPrefix,
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } },
        },
        {
          role: "system" as const,
          content: systemWithCaps.slice(activeParts.staticPrefix.length),
        },
      ]
    : _willFoldDynamicTail
      ? _nonClaudeFront
      : systemWithCaps;
  return { activeParts, _isClaudeModel, _nonClaudeDynamicTail, _willFoldDynamicTail, systemForModel };
}

/** The message history sent with this streamText call (enriched user message, request-history replay). */
export function assembleRequestMessages(
  turn: TurnState,
  cx: {
    deps: MessageProcessorDeps;
    userModelMessage: ToolEngineArgs["userModelMessage"];
    userEnrichedMessage: ToolEngineArgs["userEnrichedMessage"];
    _isClaudeModel: boolean;
    _willFoldDynamicTail: boolean;
    _nonClaudeDynamicTail: string;
    systemForModel: unknown;
    providerOpts: Record<string, unknown>;
    tools: ToolSet;
    taskContext: TaskContext;
    turnCaps: ProviderCapabilities;
    topLevelCompactThreshold: number;
    topLevelCompactKeepLast: number;
    topLevelCompactTailBudget: number;
  },
) {
  const {
    deps,
    userModelMessage,
    userEnrichedMessage,
    _isClaudeModel,
    _willFoldDynamicTail,
    _nonClaudeDynamicTail,
    systemForModel,
    providerOpts,
    tools,
    taskContext,
    turnCaps,
    topLevelCompactThreshold,
    topLevelCompactKeepLast,
    topLevelCompactTailBudget,
  } = cx;
  // Substitute the enriched user message for the current turn so the LLM sees PIL additions,
  // while leaving the DB-persisted `deps.messages` clean for future turns.
  const _canonicalMessagesForCall = (deps.messages as any[]).map((m: any) =>
    m === userModelMessage
      ? _willFoldDynamicTail
        ? foldDynamicTailIntoUserMessage(userEnrichedMessage, _nonClaudeDynamicTail)
        : userEnrichedMessage
      : m,
  );
  const requestHistory = !_isClaudeModel && deps.session ? deps.requestHistory : undefined;
  const historyScope = JSON.stringify([
    deps.session?.id,
    deps.bash.getCwd(),
    turn.runtime.modelId,
    systemForModel,
    deps.permissionMode,
    deps.bash.getSandboxMode(),
    getCompactionFocus(),
    topLevelCompactThreshold,
    topLevelCompactKeepLast,
    topLevelCompactTailBudget,
  ]);
  if (taskContext.working.active() || taskContext.working.retainedToolIds().length > 0) requestHistory?.clear();
  const historyReplay = requestHistory?.project(_canonicalMessagesForCall, historyScope);
  const _messagesForCall = historyReplay?.messages ?? _canonicalMessagesForCall;
  if (wireDebug.enabled) {
    wireDebug.logRequest({
      providerId: turn.runtime.modelInfo?.provider ?? "unknown",
      modelId: turn.runtime.modelId,
      messages: _messagesForCall as readonly unknown[],
      systemChars: (systemForModel as unknown as { length?: number })?.length ?? 0,
      toolNames: tools ? Object.keys(tools as Record<string, unknown>) : undefined,
      providerOptions: providerOpts,
    });
  }
  // sanitizeHistory is identity for every provider (kept as a hook
  // for future provider-specific quirks). Reasoning round-trips
  // natively via @ai-sdk/openai-compatible — see
  // src/providers/__tests__/reasoning-roundtrip.test.ts.
  // Fold BEFORE caching so the cache breakpoint lands on the final user
  // message rather than on a trailing system note. See
  // system-message-fold.ts: a system message after user/assistant turns
  // is unrepresentable for Anthropic and the API rejects the request.
  const _topMessagesForCall = applyAnthropicPromptCaching(
    foldMidConversationSystemMessages(
      turnCaps.sanitizeHistory(
        taskContext.enabled ? taskContext.working.project(_messagesForCall) : _messagesForCall,
      ) as typeof deps.messages,
    ) as typeof deps.messages,
    turn.runtime.modelId,
  );
  return { requestHistory, historyScope, historyReplay, _topMessagesForCall };
}

/**
 * The attempt's tool choice (attempt split, docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md).
 * Moved verbatim from runStreamAttempt.
 */
export function resolveToolChoice(
  turn: TurnState,
  cx: { tools: ToolSet; _hasResponseTools: ToolEngineArgs["_hasResponseTools"]; turnCaps: ProviderCapabilities },
): { _toolsAreEmpty: boolean; _finalToolChoice: "auto" | "none" | undefined } {
  const { tools, _hasResponseTools, turnCaps } = cx;
  // BUG-A fix — when this turn carries an empty tool set (the
  // chitchat optimization at line ~1107 drops all schemas), AI SDK
  // sends `tools:[], tool_choice:undefined` to the provider. DeepSeek
  // V4 Flash sees prior `tool_call`/`tool_result` parts still in the
  // messages history (the previous turn used 20 tools) and the
  // model stays in agent-mode — but with no schema to call, it
  // falls back to its NATIVE DSML markup syntax and emits that as
  // plain text. AI SDK does not parse the native format, so the
  // markup leaks straight to the TUI as garbage and the turn
  // produces no useful output. Setting `toolChoice:"none"` is the
  // canonical way to tell the model "you cannot call tools this
  // turn" so it emits text-only. Verified by stream_start telemetry
  // on sessions 002df4014cb4 (leak) + fc19b4daee20 (leak): both had
  // toolCount=0 + toolChoice=undefined on chitchat continuation.
  const _toolsAreEmpty = Object.keys(tools as Record<string, unknown>).length === 0;
  const _finalToolChoice: "auto" | "none" | undefined = _toolsAreEmpty
    ? "none"
    : _hasResponseTools && turnCaps.supportsClientTools(turn.runtime.modelInfo)
      ? "auto"
      : undefined;
  return { _toolsAreEmpty, _finalToolChoice };
}
