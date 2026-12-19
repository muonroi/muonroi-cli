/**
 * Built-in AI SDK tool definitions for use when MCP servers are unavailable.
 *
 * These wrap the existing tool implementations (bash, file, grep) as proper
 * AI SDK tools using dynamicTool() + jsonSchema(), ensuring correct JSON Schema
 * is sent to the API for all providers (including DeepSeek, Gemini, etc.).
 */

import { dynamicTool, jsonSchema, type ToolSet } from "ai";
import { MCP_FULL_INPUT_SCHEMA } from "../mcp/full-schema.js";
import { type AskUserOption, askUserVisibleText, resolveAskUserJobReferences } from "../orchestrator/ask-user.js";
import { requestProactiveCompact } from "../orchestrator/compact-request.js";
import { requestCouncilConvene } from "../orchestrator/council-request.js";
import { findInternalId } from "../orchestrator/internal-ids.js";
import { isUnattendedTurn } from "../orchestrator/unattended-turn.js";
import {
  analyzeImageFromSource,
  askVisionProxy,
  closeVisionSessionAndCache,
  listCachedImages,
  listOpenVisionSessions,
} from "../providers/mcp-vision-bridge.js";
import { needsVisionProxy } from "../providers/vision-proxy.js";
import { mostRecentVisionSessionId } from "../providers/vision-session.js";
import type { AgentMode } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { loadMcpServers } from "../utils/settings.js";
import { isIdealToolEntryEnabled } from "../workflow/flags.js";
import { registerFlowWorkflowTools } from "../workflow/workflow-tools.js";
import { installArgGuards } from "./arg-guard.js";
import type { BashTool } from "./bash.js";
import { createBuiltinToolContext } from "./builtin-context.js";
import {
  buildConsultParentSessionTool,
  buildDelegationAcceptTool,
  buildDelegationKillTool,
  buildDelegationListTool,
  buildDelegationReadTool,
  buildDelegationSendTool,
  buildWorkerMessageTool,
} from "./builtin-delegation-control.js";
import { buildEeQueryTool, isToolArtifactQuery } from "./builtin-ee-query.js";
import { buildGitCommitTool } from "./builtin-git-commit.js";
import { formatResult, MAX_TOOL_OUTPUT_CHARS, truncateOutput } from "./builtin-output.js";
import {
  buildBashOutputGetTool,
  buildProcessListTool,
  buildProcessLogsTool,
  buildProcessStopTool,
} from "./builtin-process-tools.js";
import { buildSearchSessionHistoryTool } from "./builtin-session-history.js";
import { buildBashTool } from "./builtin-shell-tool.js";
import { buildRetrieveToolResultTool } from "./builtin-tool-evidence.js";
import type { ToolRegistryOpts } from "./builtin-types.js";
import { buildDelegateTool, buildTaskTool } from "./builtin-worker-dispatch.js";
import { buildWorkerCapabilitiesTool, buildWorkerModelsTool } from "./builtin-worker-inventory.js";
import { buildGrepTool, buildReadFileTool } from "./builtin-workspace-read.js";
import { buildEditFileTool, buildWriteFileTool } from "./builtin-workspace-write.js";
import { registerContextLoader } from "./context-load.js";
import { nextGitSafetySeq, recordGateRun, recordVerificationRun } from "./git-safety.js";
import { registerNativeMuonroiTools } from "./native-tools.js";
import { registerNativeResearchTools } from "./research.js";
import { registerRunGateTool, resolveGateCatalog } from "./run-gate.js";
import { registerSkillTools } from "./skill-tools.js";
import { VISION_TOOL_NAMES } from "./vision-gate.js";
import { filterScopedWorkerTools } from "./worker-write-scope.js";

export { isToolArtifactQuery, MAX_TOOL_OUTPUT_CHARS, truncateOutput };

/**
 * Feed `run_gate` and `verification_run` outcomes to the push gate's ledger
 * (git-safety.ts). run_gate runs a recipe gate verbatim, so a pass counts;
 * verification_run runs a subset of test files, so only its FAILURES gate a
 * push. Refused/unavailable calls ran nothing and are not recorded.
 */
function recordGateEvidence(tools: ToolSet, sessionKey: string, cwd: string): void {
  const runGate = tools.run_gate as { execute?: (input: any, ctx: any) => Promise<unknown> } | undefined;
  if (runGate?.execute) {
    const original = runGate.execute;
    runGate.execute = async (input: any, ctx: any) => {
      const startSeq = nextGitSafetySeq();
      const out = await original(input, ctx);
      if (
        typeof out === "string" &&
        typeof input?.command === "string" &&
        !/^ERROR: run_gate_(?:refused|unavailable)/.test(out)
      )
        recordGateRun(sessionKey, cwd, input.command, !out.startsWith("ERROR"), startSeq);
      return out;
    };
  }
  const verification = tools.verification_run as { execute?: (input: any, ctx: any) => Promise<unknown> } | undefined;
  if (verification?.execute) {
    const original = verification.execute;
    verification.execute = async (input: any, ctx: any) => {
      const out = await original(input, ctx);
      if (typeof out === "string" && out.startsWith("{") && Array.isArray(input?.files)) {
        try {
          const parsed = JSON.parse(out) as { success?: unknown; output?: unknown };
          // Only a run that launched a runner carries `exit=`; argument
          // rejections are not test outcomes.
          if (typeof parsed.output === "string" && /\nexit=/.test(parsed.output))
            recordVerificationRun(sessionKey, input.files, parsed.success === true);
        } catch (err) {
          logger.file("warn", "orchestrator", "[git-safety] verification_run result not parseable", {
            operation: "recordGateEvidence",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return out;
    };
  }
}

/**
 * The tool set the model was actually shown this turn - builtins PLUS the MCP
 * tools merged in downstream by the tool engine.
 *
 * `list_tools` and `describe_tool` close over `createBuiltinTools`' local
 * `tools` object, which is built BEFORE any MCP server is connected and is
 * replaced (not mutated) by the engine's `{...rawToolSet, ...mcpTools}` merge.
 * So both tools were structurally blind to every `mcp_*` tool. Measured in the
 * 2026-09-08 graduation session: `list_tools({category:"mcp"})` returned
 * `{"mcp_count":0,"mcp":[]}` in a run where 21 `mcp_muonroi-harness__*` tools
 * were live and the very next call to one of them succeeded - and
 * `describe_tool`, whose own description advertises
 * `name='mcp_context7__something'`, would have answered "Tool not found".
 *
 * Single-orchestrator-at-a-time holds (see the EE render-sink note in
 * src/index.ts), so one slot is enough: the engine publishes the assembled set
 * for the call it is about to make, and that is the set the model can ask about.
 */
let liveToolSet: ToolSet | null = null;

/** Publish the fully-assembled tool set for `list_tools` / `describe_tool`. */
export function setLiveToolSet(next: ToolSet | null): void {
  liveToolSet = next;
}

export function createBuiltinTools(bash: BashTool, mode: AgentMode, opts?: ToolRegistryOpts): ToolSet {
  const ctx = createBuiltinToolContext(bash, mode, opts);
  const { tools, boundWriteScope, taskContext, fileTracker, gitSafetyKey } = ctx;
  if (opts?.workerMessage) {
    tools.worker_message = buildWorkerMessageTool(opts);
  }
  registerContextLoader(tools, taskContext, () => bash.getCwd(), opts?.executionRole);
  // Agent Skills: skill_load for every role (workers too); skill_create only for
  // a main that can write (agent mode or the orchestrator), never for workers.
  registerSkillTools(tools, () => bash.getCwd(), {
    allowCreate: opts?.executionRole !== "worker" && (mode === "agent" || opts?.executionRole === "orchestrator"),
    askUser: opts?.askUser && !isUnattendedTurn() ? opts.askUser : undefined,
  });

  // Native research tools (fetch_url, web_search) — always available.
  // These are the in-process replacements for the old external MCP research servers.
  registerNativeResearchTools(tools);

  tools.read_file = buildReadFileTool(ctx);

  tools.grep = buildGrepTool(ctx);

  // compact — agent-initiated proactive context compaction. The model calls
  // this to shed accumulated tool/conversation history mid-task (freeing
  // context + resetting tool-call bloat) BEFORE it hits a tool-round limit,
  // so a long task never gets interrupted. The request is queued here and
  // consumed by the tool-engine's prepareStep boundary, which forces a
  // compaction pass before the next LLM step, then the turn continues. A
  // decisions/facts snapshot is preserved and high-value tool results stay
  // rehydratable via ee_query "tool-artifact id=…". This is the proactive
  // counterpart to the reactive tool-limit auto-recover.
  tools.compact = dynamicTool({
    description:
      "Compress this turn's older history, keeping decisions, and continue the task. Elided tool evidence stays retrievable via retrieve_tool_result.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        focus: {
          type: "string",
          description: "What to preserve, e.g. the current sub-task.",
        },
      },
    }),
    execute: async (input: any) => {
      requestProactiveCompact(typeof input?.focus === "string" ? input.focus : null);
      return formatResult({
        success: true,
        output:
          'Context compaction scheduled. Continue the task; retrieve elided evidence with retrieve_tool_result and the complete original tool_call_id (never shorten it). If the ID is unknown, call retrieve_tool_result({view:"index",query:"relevant path, tool name or ID fragment"}) to discover local references. An exact-ID miss is not proof of cache loss. EE is not required. Report evidence still unavailable after local discovery explicitly.',
      });
    },
  });

  // convene_council — agent-initiated multi-model council. The model calls this
  // when THIS request genuinely warrants a cross-provider debate (conflicting
  // design tradeoffs, high-stakes decision). The request is queued here; the
  // tool-engine consumes it from the outer restart loop, runs runCouncilV2 with
  // suppressPostDebate:true (which suppresses ALL hardcoded post-debate decision
  // surface — no card, no continuation), splices the synthesis into THIS tool's
  // tool_result, and restarts the step so the model reads the conclusion as the
  // result and continues. Registered only when the council is usable so the
  // model never calls a council that cannot convene.
  if (opts?.readPilContext) {
    tools.read_pil_context = dynamicTool({
      description:
        "Read optional PIL information prepared in the background for this turn; returns immediately with available, pending or unavailable status.",
      inputSchema: jsonSchema({ type: "object", properties: {} }),
      execute: async () => formatResult(opts.readPilContext!()),
    });
  }
  if (opts?.councilConfigured && opts.startCouncil) {
    tools.convene_council = dynamicTool({
      description:
        "Launch a durable background council. Supply topic, reason, bounded context and outputContract. Returns a job receipt immediately; read the result with delegation_read.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          topic: { type: "string" },
          reason: { type: "string" },
          context: { type: "string" },
          outputContract: { type: "string" },
        },
        required: ["topic", "reason", "context", "outputContract"],
        additionalProperties: false,
      }),
      execute: async (input: any) => formatResult(await opts.startCouncil!(input)),
    });
  } else if (opts?.councilConfigured && opts.executionRole !== "orchestrator") {
    tools.convene_council = dynamicTool({
      description:
        "Convene the multi-model council to debate THIS request. Use ONLY when the task has genuinely conflicting design tradeoffs, needs a cross-provider/second-opinion review, or is a high-stakes architecture/analysis decision where a single model's view is insufficient. It runs a real multi-role debate across several models and returns a synthesized conclusion AS THIS TOOL'S RESULT. Do NOT use it for routine or low-ambiguity work — it is expensive. After calling, read the returned conclusion and continue; nothing is auto-decided for you.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Why this task needs a multi-model debate (the specific tradeoff or decision at stake).",
          },
        },
      }),
      execute: async (input: unknown, execOpts?: { toolCallId?: string }) => {
        const reason =
          input && typeof input === "object" && typeof (input as { reason?: unknown }).reason === "string"
            ? (input as { reason: string }).reason
            : null;
        requestCouncilConvene(reason, execOpts?.toolCallId ?? null);
        return formatResult({
          success: true,
          output:
            "Council convening — the multi-model debate runs now and its conclusion replaces this result before your next step. Read the conclusion, then continue.",
        });
      },
    });
  }

  // ask_user — agent-initiated question to the human. The model calls this from
  // its OWN judgment (e.g. after a convene_council conclusion, when it wants a
  // go/no-go before implementing). The CLI does NOT synthesise options or decide
  // the branch: question, options, and default all come from the model's input.
  // execute() BLOCKS until the human answers; the answer becomes the tool result.
  // Registered only when a UI answerer is wired (opts.askUser present) AND the
  // turn is not a machine-driven stage. `isUnattendedTurn()` is the second half
  // of the same contract the field doc states: a card nobody is watching can
  // never be answered, so the tool must not be offered. `/ideal`'s verify stage
  // runs as a normal top-level turn (sprint-runner.buildVerifyAgent →
  // ctx.processMessageFn), so `opts.askUser` is a live closure there — the scope
  // is what distinguishes it from a chat turn. See unattended-turn.ts for the
  // measured incident (run muc2joffe506: one ask_user cost a 600s budget and
  // discarded three verified phases).
  if (opts?.askUser && !isUnattendedTurn()) {
    const askUser = opts.askUser;
    tools.ask_user = dynamicTool({
      description:
        "Ask the human user a question; their answer is this tool's result. Use for a decision, confirmation or missing detail only the user can give, or when exploration has no clear next step. Supply `question` and optional `options` (omit for free text). Blocks until the user responds.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The exact question to put to the user.",
          },
          context: {
            type: "string",
            description: "Short context shown under the question.",
          },
          options: {
            type: "array",
            description: "Choices to pick from; omit for free text.",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                description: { type: "string" },
                value: { type: "string", description: "Returned when picked (default: label)." },
              },
              required: ["label"],
            },
          },
          defaultIndex: {
            type: "number",
            description: "Pre-selected option index (default 0).",
          },
        },
        required: ["question"],
      }),
      execute: async (input: unknown) => {
        const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
        const question = typeof obj.question === "string" ? obj.question : "";
        if (question.trim().length === 0) {
          return formatResult({
            success: false,
            output: "ask_user requires a non-empty `question`.",
          });
        }
        const rawOptions = Array.isArray(obj.options) ? obj.options : [];
        const options: AskUserOption[] = rawOptions
          .filter((o): o is Record<string, unknown> => !!o && typeof o === "object")
          .map((o) => ({
            label: typeof o.label === "string" ? o.label : String(o.label ?? ""),
            description: typeof o.description === "string" ? o.description : undefined,
            value: typeof o.value === "string" ? o.value : undefined,
          }))
          .filter((o) => o.label.length > 0);
        const info = await resolveAskUserJobReferences(
          {
            question,
            context: typeof obj.context === "string" ? obj.context : undefined,
            options: options.length > 0 ? options : undefined,
            defaultIndex: typeof obj.defaultIndex === "number" ? obj.defaultIndex : undefined,
          },
          opts?.resolveAskUserJobTitle,
        );
        // Unknown IDs, hashes and other internal fields still cannot reach the card.
        const internalId = findInternalId(askUserVisibleText(info));
        if (internalId)
          return formatResult({
            success: false,
            output: `ask_user_refused: the question contains the internal identifier "${internalId}". The user cannot act on jobIds, resultVersions, toolCallIds or messageIds: describe the work in user terms (its title or outcome), and look IDs up yourself with delegation_list or retrieve_tool_result({view:"index"}). No question was shown.`,
          });
        const answer = await askUser(info);
        return formatResult({ success: true, output: answer });
      },
    });
  }

  tools.bash = buildBashTool(ctx);

  tools.bash_output_get = buildBashOutputGetTool();

  tools.process_logs = buildProcessLogsTool(ctx);

  tools.process_stop = buildProcessStopTool(ctx);

  tools.process_list = buildProcessListTool(ctx);

  // Agent mode gets write/edit/task/delegate tools
  if (mode === "agent" || opts?.executionRole === "orchestrator") {
    // Capture delegation functions for auto-routing logic below
    const runTaskFn = opts?.runTask;
    const runDelegationFn = opts?.runDelegation;
    tools.write_file = buildWriteFileTool(ctx);

    tools.edit_file = buildEditFileTool(ctx);

    tools.git_commit = buildGitCommitTool(ctx);

    // task
    if (opts?.runTask) {
      tools.task = buildTaskTool(ctx, runTaskFn, runDelegationFn);
    }

    // consult_parent_session
    if (opts?.consultParentSession) {
      const consultParentSession = opts.consultParentSession;
      tools.consult_parent_session = buildConsultParentSessionTool(consultParentSession);
    }

    // delegate
    if (opts?.runDelegation) {
      const runDelegation = opts.runDelegation;
      tools.delegate = buildDelegateTool(ctx, runDelegation);
    }

    // delegation_read
    if (opts?.sendDelegation) {
      tools.delegation_send = buildDelegationSendTool(opts);
    }
    if (opts?.readDelegation) {
      const readDelegation = opts.readDelegation;
      tools.delegation_read = buildDelegationReadTool(readDelegation);
    }

    if (opts?.acceptDelegation) {
      tools.delegation_accept = buildDelegationAcceptTool(opts);
    }

    // delegation_list
    if (opts?.listDelegations) {
      const listDelegations = opts.listDelegations;
      tools.delegation_list = buildDelegationListTool(listDelegations);
    }

    // delegation_kill
    if (opts?.killDelegation) {
      const killDelegation = opts.killDelegation;
      tools.delegation_kill = buildDelegationKillTool(killDelegation);
    }
  }

  tools.ee_query = buildEeQueryTool(ctx);

  tools.retrieve_tool_result = buildRetrieveToolResultTool(ctx);

  tools.search_session_history = buildSearchSessionHistoryTool();

  if (mode === "agent" || opts?.executionRole === "orchestrator") {
    // Native muonroi-tools builtins — ee_health, ee_feedback, usage_forensics,
    // lsp_query, setup_guide, selfverify_*. These run IN-PROCESS; the CLI no
    // longer self-spawns itself as an MCP server to expose them to its own inner
    // agent (that self-spawn cold-started 2-3.5s and overran the build deadline,
    // and a seed-time bug once persisted a crashing vitest-worker command). The
    // muonroi-tools MCP server stays only for EXTERNAL agents. See native-tools.ts.
    registerNativeMuonroiTools(tools, { cwd: bash.getCwd(), getCwd: () => bash.getCwd(), eeContext: taskContext.ee });

    registerFlowWorkflowTools(tools, {
      cwd: bash.getCwd(),
      getCwd: () => bash.getCwd(),
      sessionModelId: opts?.modelId ?? "unknown",
      sessionId: opts?.sessionId,
      planReviewBudget: opts?.planReviewBudget,
      depth: opts?.depthTier ?? "standard",
      executionRole: opts?.executionRole,
      runTask: opts?.runTask,
      runDebate: opts?.runDebate,
      startPlanReview: opts?.startPlanReview,
      readPlanReview: opts?.readPlanReview,
      verifyWorkerEvidence: opts?.verifyWorkerEvidence,
      deliverableReport: opts?.deliverableReport,
    });
  }

  // Feature B2 — agent-callable entry into /ideal product-loop mode. Registered
  // only when the orchestrator wired an `enterIdeal` callback AND the flag is on.
  // The tool records a pending request; the top-level loop is dispatched after the
  // current turn's tool phase completes (a tool cannot stream the loop itself).
  const enterIdeal = opts?.enterIdeal;
  if (enterIdeal && isIdealToolEntryEnabled()) {
    tools.enter_ideal = dynamicTool({
      description:
        "Enter /ideal product-loop mode to plan+build the given idea; inherits the current conversation as context. " +
        "Use when the user has agreed to start building what was discussed. Records the request and hands off to the " +
        "product loop after this turn — do not call other tools expecting to continue the current turn afterward.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          idea: {
            type: "string",
            description: "The consolidated goal to build, phrased as a concrete product/feature request.",
          },
        },
        required: ["idea"],
      }),
      execute: async (input: any) => {
        const idea = typeof input?.idea === "string" ? input.idea.trim() : "";
        if (!idea) {
          return "ERROR: enter_ideal requires a non-empty `idea` describing what to build.";
        }
        enterIdeal(idea);
        return `Entering /ideal to build: ${idea}`;
      },
    });
  }

  // Vision proxy tools — only for text-only models (DeepSeek, etc.)
  if (opts?.modelId && needsVisionProxy(opts.modelId)) {
    const cwd = bash.getCwd();

    tools.analyze_image = dynamicTool({
      description:
        "Inspect an image and receive a <vision-observation> block — treat the result as your direct sight. " +
        "Use IMMEDIATELY when you encounter any image file (.png, .jpg, .gif, .webp, .svg, etc.) " +
        "or when the user references an image. Do not guess visual content. " +
        "Accepts file paths, data URIs, or base64 strings. " +
        "Optionally provide a question to focus the analysis (OCR, layout, specific UI element). " +
        "If details remain unclear, call ask_vision_proxy or ask the user for another screenshot.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          image_source: {
            type: "string",
            description: "File path to the image, a data URI (data:image/...), or raw base64 string",
          },
          question: {
            type: "string",
            description:
              "Optional specific question to focus the analysis (e.g. 'what text is in this image?', 'describe the layout')",
          },
        },
        required: ["image_source"],
      }),
      execute: async (input: any) => {
        return analyzeImageFromSource(input.image_source, input.question, cwd, undefined, opts?.sessionId);
      },
    });

    tools.ask_vision_proxy = dynamicTool({
      description:
        "Ask a follow-up about an image you are viewing (cached ID) or analyze a new file with a specific question. " +
        "Returns a <vision-observation> — respond as if you saw it yourself. " +
        "Use when any detail in a prior observation is unclear: zoom on a region, read text, compare colors, verify UI state. " +
        "Reference a cached image by ID (from list_vision_cache) or provide a file path for a new image.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "Your specific question about the image",
          },
          image_id_or_path: {
            type: "string",
            description:
              "Cached image ID (e.g. img_1) OR a file path to a new image. If omitted, uses the most recent image.",
          },
        },
        required: ["question"],
      }),
      execute: async (input: any) => {
        return askVisionProxy(input.question, input.image_id_or_path, cwd, undefined, opts?.sessionId);
      },
    });

    tools.vision_done = dynamicTool({
      description:
        "Release a vision sub-session when you no longer need to look at its image(s). " +
        "While a session is open the image stays loaded and ask_vision_proxy answers follow-ups " +
        "from what it already saw — cheap and consistent. Call this ONCE you have finished " +
        "reasoning about the image (before your final answer, or when the user moves on), " +
        "so the image bytes are freed. Omit vision_session_id to close the most recent session.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          vision_session_id: {
            type: "string",
            description:
              "Session id from the <vision-observation> block (e.g. vs_1a2b3c4d). Defaults to the most recent.",
          },
        },
      }),
      execute: async (input: any) => {
        const id = input?.vision_session_id ?? mostRecentVisionSessionId();
        if (!id) return "No open vision session to close.";
        return closeVisionSessionAndCache(id);
      },
    });

    tools.list_vision_cache = dynamicTool({
      description:
        "List all cached images available for ask_vision_proxy queries. " +
        "Shows image IDs, sources, labels, and ages.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {},
      }),
      execute: async () => {
        const cached = listCachedImages();
        if (cached.length === 0) {
          return "No cached images. Use analyze_image to analyze an image file, or take a screenshot with browser_take_screenshot.";
        }
        const open = listOpenVisionSessions();
        const openBlock =
          open.length > 0
            ? `\n\nOpen vision sessions (follow-ups are free — no re-read):\n${open
                .map(
                  (s) =>
                    `${s.id}: ${s.imageCount} image(s) [${s.labels.join(", ")}], ${s.questionsAnswered} answered — close with vision_done`,
                )
                .join("\n")}`
            : "";
        return (
          cached
            .map((c) => `${c.id}: ${c.label} (${c.source}, ${c.age})${c.hasDescription ? " [analyzed]" : ""}`)
            .join("\n") + openBlock
        );
      },
    });
  }

  // todo_write — Claude-Code-style task list. Each call REPLACES the agent's
  // current todo snapshot; the orchestrator post-processes this tool's args
  // into a task_list_update StreamChunk that the UI renders as a sticky
  // checklist panel. Status flow: pending → in_progress → completed; only
  // ONE item should be in_progress at a time. Use this when the user asks
  // for a multi-step task (≥3 distinct steps) so progress is visible.
  tools.todo_write = dynamicTool({
    description:
      "Write the full todo list (replaces the previous list) for requests with 3+ steps; one item in_progress at a time.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              subject: { type: "string" },
              activeForm: { type: "string", description: "Present-continuous form, e.g. 'Reading files'." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"],
              },
            },
            required: ["id", "subject", "status"],
          },
        },
      },
      required: ["todos"],
    }),
    execute: async (input: any) => {
      const todos: Array<{ id?: unknown; subject?: unknown; activeForm?: unknown; status?: unknown }> = Array.isArray(
        input?.todos,
      )
        ? input.todos
        : [];
      const counts = { completed: 0, inProgress: 0, pending: 0, total: todos.length };
      for (const t of todos) {
        if (t.status === "completed") counts.completed++;
        else if (t.status === "in_progress") counts.inProgress++;
        else counts.pending++;
      }
      return `Tracking ${counts.total} todo${counts.total !== 1 ? "s" : ""}: ${counts.completed} done · ${counts.inProgress} in progress · ${counts.pending} queued.`;
    },
  });

  // Vision-tool gate: drop the 3 vision-proxy tools on turns with no plausible
  // image involvement. Built then deleted (closures are cheap) to avoid
  // re-indenting the tool definitions above. todo_write + core tools untouched.
  if (opts?.includeVisionTools === false) {
    for (const name of VISION_TOOL_NAMES) delete tools[name];
  }

  // ── Agent introspection tools: help the inner agent discover capabilities ──
  // These are always added last (after all filtering) so list_tools reflects reality.
  if (opts?.executionRole === "orchestrator") {
    tools.worker_models = buildWorkerModelsTool(opts);
    tools.worker_capabilities = buildWorkerCapabilitiesTool();
  }

  tools.list_mcp_servers = dynamicTool({
    description:
      "List every MCP server in the current user config (enabled or not). Returns id, label, enabled, transport, endpoint, and recommended_native (if any). " +
      "Use this to discover exactly what MCPs you have right now. For each MCP, see if there is a preferred native replacement (e.g. fetch_url instead of legacy fetch). " +
      "Memory, playwright, figma removed from defaults. Only enabled servers contribute tools this turn.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
    execute: async () => {
      const servers = loadMcpServers();

      // Native replacement recommendations (helps agent choose better tools)
      const RECOMMENDATIONS: Record<string, string | null> = {
        fetch: "Prefer native fetch_url (faster, always available, no external spawn).",
        tavily: "Prefer native web_search (direct Tavily API call, same results).",
        context7: "Consider keeping for library docs, or cache important docs into Experience Engine for offline use.",
        "muonroi-docs": null, // already our own controlled service
        playwright: "Use for full browser interaction/screenshots only; fetch_url sufficient for most content needs.",
        memory: "Use native ee_query / ee_write (Experience Engine) instead.",
        figma: "Add manually only if needed; no native equivalent yet.",
      };

      const summary = servers.map((s) => {
        const rec = RECOMMENDATIONS[s.id] ?? null;
        return {
          id: s.id,
          label: s.label,
          enabled: s.enabled,
          transport: s.transport,
          endpoint: s.url || (s.command ? `${s.command} ${(s.args || []).join(" ")}` : undefined),
          recommended_native: rec,
        };
      });

      return JSON.stringify({ count: summary.length, servers: summary }, null, 2);
    },
  });

  tools.list_tools = dynamicTool({
    description:
      "Compact grouped summary of every tool available this turn. " +
      "native = always-on builtins (fetch_url, web_search, bash, read_file, grep, ee_query, list_mcp_servers, list_tools, ...). " +
      "mcp = tools from your enabled MCP servers (prefixed mcp_<server-id>__). " +
      "Each line: name + short description (tells you purpose and rough usage). " +
      "Call list_mcp_servers() to see your MCP sources, then this to see concrete tools + how to use them. Full parameter schemas are in the system tool list this turn.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["all", "native", "mcp"],
          description: "Optional filter.",
        },
      },
      additionalProperties: false,
    }),
    execute: async (input: any) => {
      const cat = (input?.category as string) || "all";
      const grouped: { native: string[]; mcp: string[] } = { native: [], mcp: [] };

      const visible =
        opts?.getToolSet?.() ?? (boundWriteScope ? filterScopedWorkerTools(tools, tools) : (liveToolSet ?? tools));
      for (const [name, tool] of Object.entries(visible)) {
        const t = tool as { description?: string };
        const shortDesc = (t.description || "").split("\n")[0].slice(0, 140);
        const entry = `${name}: ${shortDesc}`;
        if (name.startsWith("mcp_")) {
          if (cat === "all" || cat === "mcp") grouped.mcp.push(entry);
        } else {
          if (cat === "all" || cat === "native") grouped.native.push(entry);
        }
      }

      grouped.native.sort();
      grouped.mcp.sort();

      return JSON.stringify(
        {
          total: Object.keys(visible).length,
          native_count: grouped.native.length,
          mcp_count: grouped.mcp.length,
          ...grouped,
          note: "Native tools are always preferred. MCP tools only from servers where enabled=true (see list_mcp_servers).",
        },
        null,
        2,
      );
    },
  });

  tools.describe_tool = dynamicTool({
    description:
      "Get detailed usage information for a specific tool by name. Returns description, full input schema (parameters), and a short usage example or note. " +
      "Call this when you need precise 'how to use' details for a tool (e.g. describe_tool with name='fetch_url' or name='mcp_context7__something'). " +
      "This complements list_tools and list_mcp_servers.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Exact tool name (e.g. 'fetch_url', 'web_search', 'mcp_context7__search' or any from list_tools)",
        },
      },
      required: ["name"],
      additionalProperties: false,
    }),
    execute: async (input: any) => {
      const name = typeof input?.name === "string" ? input.name.trim() : "";
      if (!name) return "ERROR: name is required";

      const tool = (
        (opts?.getToolSet?.() ??
          (boundWriteScope ? filterScopedWorkerTools(tools, tools) : (liveToolSet ?? tools))) as any
      )[name];
      if (!tool) {
        return JSON.stringify(
          {
            name,
            error: "Tool not found in current tool set. Use list_tools to see available names.",
          },
          null,
          2,
        );
      }

      const t = tool as { description?: string; inputSchema?: unknown; [MCP_FULL_INPUT_SCHEMA]?: unknown };
      // MCP tools ship a permissive placeholder schema to the model (Phase M1
      // lazy schema loading, src/mcp/runtime.ts). Serving that placeholder here
      // made describe_tool useless for exactly the tools it exists for: a model
      // asking "what are this MCP tool's parameters?" got `{properties:{}}` and
      // then guessed. Prefer the real schema the MCP server advertised.
      const schema = t[MCP_FULL_INPUT_SCHEMA] || t.inputSchema || (tool as any).parameters || null;

      // Provide a minimal example note for common tools
      const examples: Record<string, string> = {
        fetch_url: 'Example: {"url": "https://example.com/docs", "format": "markdown"}',
        web_search: 'Example: {"query": "muonroi building block best practices", "maxResults": 5}',
        list_mcp_servers: "Call with no args: {}",
        list_tools: 'Example: {"category": "native"}',
      };

      return JSON.stringify(
        {
          name,
          description: t.description,
          inputSchema: schema,
          example: examples[name] || "See inputSchema above. Call with correct parameters.",
          note: "Use the exact parameters from inputSchema when calling this tool.",
        },
        null,
        2,
      );
    },
  });

  // N1 — executor-side malformed-args guard, applied to EVERY builtin after all
  // register* helpers have contributed, so a tool added later cannot miss it.
  // The provider does not enforce the schemas it is shown (`grep` declares
  // required:["pattern"] and still received 94 keyless calls), so this is the
  // only layer that can stop a keyless / elision-marker call before it runs.
  // See src/tools/arg-guard.ts for the measured failure it exists for.
  // Host-executed recipe gates for file-scoped agent workers (src/tools/run-gate.ts).
  // Registered before the arg guard so it gets the same malformed-args protection.
  if (boundWriteScope && mode === "agent")
    registerRunGateTool(tools, {
      cwd: bash.getCwd(),
      catalog: opts?.gateCatalog ?? resolveGateCatalog(bash.getCwd()),
      boundScope: boundWriteScope,
      currentScope: opts?.currentWriteScope,
      onViolation: opts?.onGateViolation,
    });

  recordGateEvidence(tools, gitSafetyKey, bash.getCwd());
  installArgGuards(tools, gitSafetyKey);

  return opts?.writeScope !== undefined ? filterScopedWorkerTools(tools, tools) : tools;
}
