// Tool-set assembly of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): the raw tool set
// (builtins + MCP + PIL response tools) and the execution wrapping (approval,
// mutation gate, write mutex, tool-activity window). The `buildTurnToolPipeline`
// call between the two stays in tool-engine.ts. Moved verbatim; locals shared
// with the rest of the turn are read through TurnState / AttemptState.
// Must not import tool-engine.ts or message-processor.ts.

import type { ToolSet } from "ai";
import { acquireMcpTools } from "../mcp/client-pool";
import { publishNeedsKey } from "../mcp/needs-key-bus";
import { dropRedundantFsMcpTools, filterMcpServersByMessage } from "../mcp/smart-filter";
import { mentionsEcosystemScope } from "../playbook/directives.js";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import { getProviderCapabilities } from "../providers/capabilities.js";
import { listCachedImages } from "../providers/mcp-vision-bridge.js";
import { captureToolSchemas } from "../providers/patch-zod-schema.js";
import { requireRuntimeProvider } from "../providers/runtime.js";
import { logInteraction } from "../storage/index.js";
import { createBuiltinTools, setLiveToolSet } from "../tools/registry.js";
import { visionToolsNeeded } from "../tools/vision-gate.js";
import type { StreamChunk } from "../types/index";
import { isBackgroundAutoWakeEnabled } from "../utils/background-jobs.js";
import { setLoopBreadcrumb } from "../utils/event-loop-monitor.js";
import { logger } from "../utils/logger.js";
import { openUrl } from "../utils/open-url.js";
import { loadMcpServers } from "../utils/settings";
import { isFirstTurnToolsEnabledByProject } from "../utils/settings.js";
import { isFlowHardGateEnabled } from "../workflow/flags.js";
import { evaluateMutationGate, WORKFLOW_READ_ONLY_TOOLS } from "../workflow/mutation-gate.js";
import type { createPlanReviewBudget } from "../workflow/review-budget.js";
import { isEndTurnAfterDispatchEnabled } from "./dispatch-only-turn.js";
import { filterExecutionTools, liveWorkerModelIds } from "./orchestration-policy.js";
import type { SubAgentCapState } from "./sub-agent-cap.js";
import type { TaskContext } from "./task-context.js";
import { beginToolActivity, endToolActivity, withToolActivity } from "./tool-activity.js";
import { buildToolApprovalInfo, type ToolApprovalVerdict, toolApprovalDeniedResult } from "./tool-approval.js";
import { runWorkflowReviewCouncil } from "./tool-engine-council.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { AttemptState, TurnState } from "./tool-engine-state.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import { SimpleMutex, selectRawToolSet } from "./tool-engine-turn-setup.js";
import { combineAbortSignals } from "./tool-utils";

/**
 * Assembles the attempt's raw tool set. A generator because the MCP warm-up
 * notices are yielded mid-assembly. Writes `attempt.closeMcp` as soon as the
 * MCP bundle is acquired, so the attempt's finally closes it even if a later
 * step throws.
 */
export async function* assembleRawToolSet(
  turn: TurnState,
  attempt: AttemptState,
  cx: {
    args: ToolEngineArgs;
    deps: MessageProcessorDeps;
    userMessage: ToolEngineArgs["userMessage"];
    pilCtx: ToolEngineArgs["pilCtx"];
    planReviewBudget: ReturnType<typeof createPlanReviewBudget>;
    taskContext: TaskContext;
    signal: ToolEngineArgs["signal"];
    turnModelId: ToolEngineArgs["turnModelId"];
    councilConfigured: boolean;
    isChitchat: ToolEngineArgs["isChitchat"];
    _hasResponseTools: ToolEngineArgs["_hasResponseTools"];
    _pilResponseTools: ToolEngineArgs["_pilResponseTools"];
  },
): AsyncGenerator<
  StreamChunk,
  { rawToolSet: ToolSet; baseToolsRaw: ToolSet; turnCaps: ProviderCapabilities },
  unknown
> {
  const {
    args,
    deps,
    userMessage,
    pilCtx,
    planReviewBudget,
    taskContext,
    signal,
    turnModelId,
    councilConfigured,
    isChitchat,
    _hasResponseTools,
    _pilResponseTools,
  } = cx;
  // Vision-tool gate: for vision-proxy (text-only) models the registry
  // adds 3 image tools (~500-700 tok) on every turn. Drop them when the
  // turn has no plausible image involvement. Bias is KEEP — retained on
  // any image signal, attachment, cached image, or prior-tool turn.
  const includeVisionTools = visionToolsNeeded({
    userMessage,
    messages: deps.messages as unknown[],
    cachedImageCount: listCachedImages().length,
    priorTurnHadTools: (deps.messages as ReadonlyArray<{ role?: string }>).some((m) => m?.role === "tool"),
  });
  const depthTier =
    (pilCtx as { modelDepthTier?: "quick" | "standard" | "heavy" | null }).modelDepthTier ??
    ((pilCtx as { complexityTier?: string | null }).complexityTier as "quick" | "standard" | "heavy" | undefined) ??
    "standard";
  // task/delegate modelId enum = the live worker inventory. Stable across steps unless a
  // worker model is refused mid-session (recordModelRejection), which drops that id from the
  // enum: one deliberate schema change per refusal, so the model stops choosing it.
  const workerModelIds =
    deps.executionRole === "orchestrator" ? await liveWorkerModelIds(deps.providerId, deps.modelId) : undefined;
  const baseToolsRaw = createBuiltinTools(deps.bash, deps.mode, {
    planReviewBudget,
    executionRole: deps.executionRole,
    // Offer `endTurn` only where the host will honour it: a wake-poll agent
    // with the feature and auto-wake both on.
    hasWakePoll: deps.hasWakePoll === true && isEndTurnAfterDispatchEnabled() && isBackgroundAutoWakeEnabled(),
    credentialedProvider: deps.providerId,
    workerModelIds,
    orchestratorModelId: deps.modelId,
    taskContext,
    runTask: (request, abortSignal) => deps.runTask(request, combineAbortSignals(signal, abortSignal)),
    runDelegation: (request, abortSignal) => deps.runDelegation(request, combineAbortSignals(signal, abortSignal)),
    readDelegation: (id, artifact) => deps.readDelegation(id, artifact),
    sendDelegation: deps.sendDelegation,
    acceptDelegation: deps.acceptDelegation,
    startCouncil: deps.startCouncil,
    startPlanReview: deps.startPlanReview,
    readPlanReview: deps.readPlanReview,
    verifyWorkerEvidence: deps.verifyWorkerEvidence,
    deliverableReport: deps.deliverableReport,
    listDelegations: () => deps.listDelegations(),
    killDelegation: (id) => deps.killDelegation(id),
    modelId: turnModelId,
    depthTier,
    sessionId: deps.session?.id,
    includeVisionTools,
    consultParentSession: deps.consultParentSession,
    // Register convene_council only when the council is actually usable
    // for this session (enough configured roles) — else the model could
    // call a council that can't convene.
    councilConfigured,
    readPilContext: args.pilSupplement ? () => args.pilSupplement.read() : undefined,
    askUser: deps.askUser,
    resolveAskUserJobTitle: deps.resolveAskUserJobTitle,
    enterIdeal: deps.enterIdeal,
    runDebate: (topic: string, abortSignal?: AbortSignal, synthesisOutputContract?: string) =>
      runWorkflowReviewCouncil(
        deps,
        topic,
        combineAbortSignals(signal, abortSignal),
        abortSignal,
        synthesisOutputContract,
      ),
  });
  // Top-level cumulative cap state. We accumulate the raw tool set
  // (base + MCP + PIL response tools) across the assembly below,
  // then apply the cap once. Tier ratios are looser than the
  // sub-agent cap (50%/80%) so casual single-tool turns are not
  // trimmed. See sub-agent-cap.ts.
  // Chitchat: drop builtin tools too (not just MCP). A 1-word greeting
  // never needs bash/read_file/edit_file/grep — those schemas alone
  // cost ~1.5K input tokens on this CLI. Falls back to baseTools for
  // every non-chitchat turn (PIL gates conservatively).
  //
  // BUG-A guard — when prior turns already issued tool_calls (their
  // results still live in the messages history), DROPPING tools on a
  // continuation chitchat ("tiếp tục" / "continue") causes two
  // failures: (1) DeepSeek goes into native DSML markup fallback
  // because it sees tool-call history but no schema (visible in
  // sessions 002df4014cb4 + fc19b4daee20); (2) the agent has no way
  // to actually CONTINUE the prior task — the user's clear intent.
  // Detect prior-tool-context and keep the base tool set in that
  // case. The 1.5K token saving for true greetings (no prior tool
  // history) is preserved.
  const turnCaps = getProviderCapabilities(requireRuntimeProvider(turn.runtime));
  const _priorTurnHadTools = (deps.messages as ReadonlyArray<{ role?: string }>).some((m) => m?.role === "tool");
  // Direct-answer mode: purely informational Q&A (no code changes).
  // Strip write tools (bash, edit_file, write_file) AND skip MCP;
  // only readonly tools remain (read_file, grep, ee_query, etc.).
  const isDirectAnswer = (pilCtx as { directAnswer?: boolean }).directAnswer === true;
  // Parity fix (G2): a project's own AGENTS.md/CLAUDE.md may require a
  // tool call unconditionally at session start (e.g. FRAMEWORK.md's
  // "ON SESSION START: run bash shipd-verify/briefing.sh") regardless
  // of how trivial the user's own first message looks ("xin chào"
  // classifies as chitchat/DIRECT_ANSWER every time). Measured live
  // (session 08a9c9a84990): the chitchat branch below gave the turn
  // ZERO tools, the model tried to honor the project instruction
  // anyway, and — having no tool schema to call — emitted raw native
  // tool-call markup as its entire answer (caught, but not usefully
  // recovered, by tool-markup-guard.ts's leak detector). The existing
  // BUG-A guard above already carves an exception into this same
  // ternary for "prior turns had tools"; this is the analogous
  // exception for "first turn, and the project might need one; give
  // it the full tool set rather than guessing which subset". Bounded
  // to the FIRST turn only (`_userTurnCount <= 1`, mirroring the
  // `turnIndex` computed the same way in message-processor.ts) so
  // this never re-widens tools on an ordinary later chitchat turn —
  // the existing token-saving intent is unaffected past turn 1.
  //
  // Round 2 (G2 MEDIUM scope): giving the full tool set to ANY project
  // that merely HAS an instructions file was itself a cost/latency
  // change for every user of this CLI, most of whom have no
  // session-start-script requirement. Made explicit opt-in —
  // `isFirstTurnToolsEnabledByProject()` reads the project's own
  // `.muonroi-cli/settings.json` `firstTurnTools: true`, mirroring
  // `isModelPinnedByProject()`'s pattern — instead of firing on the
  // mere presence of AGENTS.md/CLAUDE.md.
  const _userTurnCount = (deps.messages as ReadonlyArray<{ role?: string }>).filter((m) => m?.role === "user").length;
  const _isFirstTurn = _userTurnCount <= 1;
  const _firstTurnToolsEnabled = _isFirstTurn && isFirstTurnToolsEnabledByProject();
  let rawToolSet: ToolSet =
    deps.executionRole === "orchestrator"
      ? { ...baseToolsRaw }
      : selectRawToolSet({
          baseTools: baseToolsRaw,
          supportsClientTools: turnCaps.supportsClientTools(turn.runtime.modelInfo),
          firstTurnToolsEnabled: _firstTurnToolsEnabled,
          isChitchat,
          isDirectAnswer,
          priorTurnHadTools: _priorTurnHadTools,
        });
  // MCP skip: chitchat / direct-answer / greeting inputs don't need 7 MCP servers'
  // worth of tool schemas (~20K input tokens). PIL Layer 1 already
  // gates this conservatively (≤10 chars + ≤2 words OR brain "none").
  if (
    deps.executionRole !== "orchestrator" &&
    deps.mode === "agent" &&
    (!isChitchat || _priorTurnHadTools) &&
    !isDirectAnswer &&
    turnCaps.supportsClientTools(turn.runtime.modelInfo)
  ) {
    // Smart MCP filter: drop OPTIONAL MCP servers whose category the
    // current message gives no signal for. Browser/vision servers
    // (Playwright/Chrome/Figma/Canva) skip unless the message touches a
    // page; docs/web servers (context7/fetch) skip unless the message
    // looks like an external lookup. Each MCP contributes 8-15 tools at
    // ~150 tok each, so local code work — the majority of turns — saves
    // ~13K input tokens it would otherwise pay every turn. Domain
    // servers (filesystem/tools/harness) always pass through. Logic is
    // a pure helper (src/mcp/smart-filter.ts) so it is unit-tested.
    // Override with MUONROI_DISABLE_SMART_MCP=1.
    const filteredServers = filterMcpServersByMessage(loadMcpServers(), userMessage, {
      disabled: process.env.MUONROI_DISABLE_SMART_MCP === "1",
    });
    // Ecosystem question → muonroi-docs is the authoritative source the
    // agent is nudged to consult FIRST. Wait for it specifically beyond the
    // normal deadline so a cold first-connect lands THIS turn instead of
    // "ready next turn" (session 584ba476c07a: first ecosystem question
    // missed docs while warming → agent guessed from local files).
    const criticalServerIds = mentionsEcosystemScope(userMessage)
      ? filteredServers.filter((s) => /(^|[-_])docs([-_]|$)/.test(s.id) && /muonroi/i.test(s.id)).map((s) => s.id)
      : undefined;
    // MCP non-blocking: acquireMcpTools self-bounds — it connects servers
    // in parallel and returns PARTIAL results at its internal deadline
    // (fast/cached servers included; slow first-connects reported in
    // .errors and available next turn). Clients are POOLED across turns
    // (client-pool.ts), so a server cold-spawns at most once per session
    // instead of every turn. No outer race: the old race discarded the
    // WHOLE bundle on timeout (Phase 1c — session f6f7881a5fae).
    let mcpBundle: any = null;
    try {
      mcpBundle = await acquireMcpTools(filteredServers, {
        onOAuthRequired: (_serverId, url) => {
          // Server-supplied URL is untrusted — openUrl validates the
          // scheme and spawns via execFile (no shell), closing the
          // command-injection vector the old exec() opener had.
          openUrl(url);
        },
        ...(criticalServerIds && criticalServerIds.length > 0 ? { criticalServerIds } : {}),
      });
    } catch (err) {
      logger.error("mcp", "buildMcpToolSet failed, proceeding with builtins only", { error: err });
    }
    if (mcpBundle) {
      attempt.closeMcp = mcpBundle.close;
      // Surface enabled-but-keyless servers to the TUI's inline fix card.
      // The bus dedupes per server per session, so re-publishing every
      // turn is a no-op after the first announcement.
      if (Array.isArray(mcpBundle.needsKey) && mcpBundle.needsKey.length > 0) {
        publishNeedsKey(mcpBundle.needsKey);
      }
      // Drop filesystem-MCP read/write/edit tools that duplicate the
      // first-class builtin file tools. Without this, models re-read the
      // SAME file via both `read_file` and `mcp_filesystem__read_text_file`
      // (live grok session f5dfab0ce0ca: a 772-line file read 6×), wasting
      // ~150 tok/schema PLUS re-injecting whole files into context. The
      // builtins are strictly better (read-before-write, LSP, CRLF match,
      // dedup/read-budget wrappers). Non-duplicate fs tools are untouched.
      const _builtinToolNames = new Set(Object.keys(rawToolSet));
      const { tools: _dedupedMcpTools, dropped: _droppedFsMcp } = dropRedundantFsMcpTools(
        mcpBundle.tools,
        _builtinToolNames,
      );
      rawToolSet = { ...rawToolSet, ..._dedupedMcpTools };
      // muonroi-tools is THIS CLI: every tool it exposes (ee_query,
      // ee_feedback, ee_health, usage_forensics, lsp_query, setup_guide,
      // selfverify_*) is now a NATIVE in-process builtin (src/tools/
      // native-tools.ts) — strictly better (no subprocess, no cold-start).
      // If an external/legacy config still self-spawns muonroi-tools, drop
      // any MCP twin whose native equivalent is present so the model never
      // sees two interchangeable copies. (The CLI no longer self-spawns it
      // by default — see auto-setup.ts.)
      for (const key of Object.keys(rawToolSet)) {
        const twin = key.match(/^mcp_muonroi-tools__(.+)$/);
        // ee_health folded into native ee_query(action="health").
        if (twin && (rawToolSet[twin[1]!] || (twin[1] === "ee_health" && rawToolSet.ee_query))) delete rawToolSet[key];
      }
      if (_droppedFsMcp.length > 0 && deps.session) {
        try {
          logInteraction(deps.session.id, "routing", {
            model: turnModelId,
            data: { droppedRedundantFsMcp: _droppedFsMcp },
          });
        } catch (err) {
          // Intentional ignore: telemetry must never break the turn; logged at debug.
          logTelemetryFailure("routing", err);
        }
      }
      if (mcpBundle.errors.length > 0) {
        // A pooled server that is still cold-starting is NOT "unavailable"
        // — it's warming up and will be ready next turn. Only surface
        // GENUINE failures as "unavailable"; show warming servers as a
        // soft, non-alarming note (and only the first time, since the
        // pool connects them in the background).
        const warming = mcpBundle.errors.filter((e: string) => /still connecting/.test(e));
        const failed = mcpBundle.errors.filter((e: string) => !/still connecting/.test(e));
        if (failed.length > 0) {
          yield { type: "content", content: `MCP unavailable: ${failed.join(" | ")}\n\n` };
        }
        if (warming.length > 0) {
          const names = warming.map((e: string) => e.split(":")[0]).join(", ");
          yield { type: "content", content: `MCP warming up (${names}) — ready from the next turn.\n\n` };
        }
      }
    }
  }

  // PIL response tools: inject structured output tool when taskType detected
  if (_hasResponseTools && turnCaps.supportsClientTools(turn.runtime.modelInfo)) {
    rawToolSet = { ...rawToolSet, ..._pilResponseTools };
    captureToolSchemas(_pilResponseTools);
  }
  return { rawToolSet, baseToolsRaw, turnCaps };
}

/**
 * Wraps every executable tool of the turn's pipeline output in place: host-owned
 * approval, the FLOW mutation gate, the write mutex and the tool-activity window.
 * Returns the read-only tool set the prepareStep reminder also consults.
 */
export function wrapToolExecutions(
  tools: ToolSet,
  attempt: AttemptState,
  cx: { deps: MessageProcessorDeps; signal: ToolEngineArgs["signal"]; pilCtx: ToolEngineArgs["pilCtx"] },
): { READ_ONLY_TOOLS: Set<string> } {
  const { deps, signal, pilCtx } = cx;
  // Wrap non-read-only tools in a turn-scoped mutex to prevent race conditions during parallel execution.
  const writeMutex = new SimpleMutex();
  const READ_ONLY_TOOLS = new Set([
    ...WORKFLOW_READ_ONLY_TOOLS,
    "read_file",
    "grep",
    "bash_output_get",
    "process_list",
    "delegation_read",
    "delegation_ack",
    "delegation_list",
    "delegate",
    "ask_user",
    "delegation_kill",
    "ee_query",
    "ee_health",
    "usage_forensics",
    "lsp_query",
    "setup_guide",
    "convene_council",
    "read_pil_context",
    "selfverify_status",
    "selfverify_result",
    "selfverify_list",
    "list_vision_cache",
    "ee_feedback",
    "ee_write",
  ]);

  /**
   * Tools that perform mutations (writes, edits, side-effects).
   * MUTATION_TOOLS are read from this set to route them through the mutation
   * gate and prevent accidental execution when FLOW hard gate is active.
   * Registration: add the tool name string to this set and ensure the tool
   * itself is wired in the tool assembly step.
   */
  const MUTATION_TOOLS = new Set(["lsp_mutation_preview"]);

  // Task 8: native FLOW mutation gate. Read once per turn (not per call) since
  // hardGateEnabled/directAnswer don't change mid-turn; the gate itself
  // re-reads STATE.md per call (cheap fs read) so it stays live if the
  // model advances phase/verdict mid-turn via flow_* tools.
  const flowHardGateEnabled = isFlowHardGateEnabled();
  const flowDirectAnswer = (pilCtx as { directAnswer?: boolean }).directAnswer;

  for (const name of Object.keys(tools)) {
    const tool = tools[name];
    if (!tool || typeof tool.execute !== "function") continue;
    // Safe mode asks before main's own direct reads. The ask happens INSIDE
    // execute (host-owned, see tool-approval.ts), never via the SDK's
    // needsApproval: an SDK approval pauses the loop and this host cannot
    // resume it, so any SDK policy present is folded into the same gate.
    const sdkApprovalPolicy = tool.needsApproval;
    // skill_create writes a file, so safe mode asks for it in every role
    // that can see it (workers never receive it).
    const mainReadNeedsApproval =
      deps.permissionMode === "safe" &&
      ((deps.executionRole === "orchestrator" && (name === "read_file" || name === "grep")) || name === "skill_create");
    tool.needsApproval = false;
    const originalExecute = tool.execute;
    // Read-only tools skip the mutation gate and the write mutex, but ALL
    // tools get a breadcrumb: a freeze can start under any of them, and a
    // block report that cannot name a suspect is much weaker evidence.
    const guarded = !READ_ONLY_TOOLS.has(name) && !name.startsWith("respond_");
    tool.execute = async (input: any, context: any) => {
      // Never cleared, only overwritten — a block often starts just AFTER
      // a tool returns (the 2026-07-16 freeze began on the tick after a
      // bash result), so "after:bash" is exactly the clue we want. Also
      // why this is not a stack: with parallel tool calls, last-writer-
      // wins is the honest summary; the CPU profile is the real evidence.
      setLoopBreadcrumb(`tool:${name}`);
      let mustAsk = mainReadNeedsApproval;
      if (!mustAsk && typeof sdkApprovalPolicy === "function") {
        mustAsk =
          (await sdkApprovalPolicy.call(tool, input, {
            toolCallId: context?.toolCallId,
            messages: context?.messages ?? [],
            experimental_context: context?.experimental_context,
          })) === true;
      } else if (!mustAsk) {
        mustAsk = sdkApprovalPolicy === true;
      }
      if (mustAsk) {
        // Waits on a human — outside the tool-activity window below, whose
        // deadline is for work; askToolApproval holds the watchdogs itself.
        const verdict: ToolApprovalVerdict = deps.askToolApproval
          ? await deps.askToolApproval(
              buildToolApprovalInfo(name, input, context?.toolCallId),
              combineAbortSignals(signal, context?.abortSignal),
            )
          : "no-approver";
        if (verdict !== "allow") return toolApprovalDeniedResult(name, verdict);
      }
      // Tell the top-level turn watchdog this turn is WORKING, not hung,
      // for as long as this call stays inside its own declared deadline.
      // Without it a single long tool call (session 708f0fc4ac8b ran
      // `bun test` with timeout=120000 against a 120s turn-idle window)
      // trips the idle timer and a healthy turn is killed as hung.
      const activityId = beginToolActivity((input as { timeout?: number } | undefined)?.timeout);
      attempt.ownedToolActivities.add(activityId);
      return await withToolActivity(activityId, async () => {
        try {
          if (!guarded) return await originalExecute(input, context);
          const gate = evaluateMutationGate(deps.bash.getCwd(), {
            toolName: name,
            hardGateEnabled: flowHardGateEnabled,
            directAnswer: flowDirectAnswer,
            input,
          });
          if (gate.blocked) {
            // Return the SAME shape the wrapped tool returns — a string. The
            // guarded tools (write_file/edit_file/bash/…) all resolve to a
            // string via formatResult, and the AI SDK feeds `execute`'s return
            // value straight back as the tool-result the model reads. Returning
            // a `{success,output,error}` object here made that value serialize
            // to EMPTY: the gate still prevented the write (verified: target
            // file absent), but the model was told nothing, so it could not act
            // on "call flow_status → flow_discuss → flow_plan → flow_plan_review"
            // and just saw a blank result. Measured in flow-hard-gate: round 2's
            // tool-result value was "\n\n[step 1 mirror] …" — only the
            // convergence-mirror note appended to an empty string.
            return gate.reason;
          }
          return await writeMutex.run(() => originalExecute(input, context));
        } finally {
          endToolActivity(activityId);
          attempt.ownedToolActivities.delete(activityId);
          setLoopBreadcrumb(`after-tool:${name}`);
        }
      });
    };
  }
  return { READ_ONLY_TOOLS };
}

/**
 * The attempt's tool set (attempt split, docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md):
 * raw set, execution-role filter, the live set `list_tools` reads, the turn pipeline, the
 * execute wrappers and the schema capture. Moved verbatim from runStreamAttempt.
 */
export async function* buildAttemptTools(
  turn: TurnState,
  attempt: AttemptState,
  cx: {
    args: ToolEngineArgs;
    planReviewBudget: ReturnType<typeof createPlanReviewBudget>;
    taskContext: TaskContext;
    councilConfigured: boolean;
    /** The turn's tool pipeline (composed in tool-engine.ts) over this attempt's raw tool set. */
    buildPipeline: (rawToolSet: ToolSet, contextWindow: number) => { tools: ToolSet; capState: SubAgentCapState };
    contextWindow: number;
  },
): AsyncGenerator<
  StreamChunk,
  { tools: ToolSet; turnCaps: ProviderCapabilities; READ_ONLY_TOOLS: Set<string> },
  unknown
> {
  const { args, planReviewBudget, taskContext, councilConfigured, buildPipeline, contextWindow } = cx;
  const { deps, userMessage, pilCtx, signal, turnModelId, isChitchat, _hasResponseTools, _pilResponseTools } = args;
  const assembledTools = yield* assembleRawToolSet(turn, attempt, {
    args,
    deps,
    userMessage,
    pilCtx,
    planReviewBudget,
    taskContext,
    signal,
    turnModelId,
    councilConfigured,
    isChitchat,
    _hasResponseTools,
    _pilResponseTools,
  });
  const { baseToolsRaw, turnCaps } = assembledTools;
  let rawToolSet: ToolSet = assembledTools.rawToolSet;

  // Publish the assembled set so `list_tools` / `describe_tool` can see the
  // MCP tools too. They close over createBuiltinTools' local object, which
  // is built before any MCP server connects and is REPLACED (not mutated)
  // by the spread merges above - so without this both answered as if no
  // mcp_* tool existed. See setLiveToolSet in src/tools/builtin-introspection.ts.
  rawToolSet = filterExecutionTools(rawToolSet, baseToolsRaw, deps.executionRole ?? "worker");
  setLiveToolSet(rawToolSet);
  const pipeline = buildPipeline(rawToolSet, contextWindow);
  // Expose the cap state so the reactive-delegation signal can read this
  // turn's cumulative tool load at turn end (see report at success exit).
  turn._topLevelCapState = pipeline.capState;
  const tools: ToolSet = pipeline.tools;

  const { READ_ONLY_TOOLS } = wrapToolExecutions(tools, attempt, { deps, signal, pilCtx });

  captureToolSchemas(tools);
  return { tools, turnCaps, READ_ONLY_TOOLS };
}
