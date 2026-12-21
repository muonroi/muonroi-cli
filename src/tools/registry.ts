/**
 * One job: assemble a turn's builtin tool set. Builds the shared context,
 * registers every tool in a FIXED order under its registration condition (the
 * provider tool array follows insertion order, so the order is part of the
 * prompt-cache prefix; registry-manifest-golden.test.ts pins it), then
 * post-processes in a fixed order: vision gate, run_gate, gate evidence, arg
 * guards, scoped-worker filter. Each tool's definition lives in a builtin-*.ts
 * module; none of them imports this file.
 */

import type { ToolSet } from "ai";
import { isUnattendedTurn } from "../orchestrator/unattended-turn.js";
import { needsVisionProxy } from "../providers/vision-proxy.js";
import type { AgentMode } from "../types/index.js";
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
import { buildAskUserTool, buildBackgroundCouncilTool, buildQueuedCouncilTool } from "./builtin-escalation.js";
import { recordGateEvidence } from "./builtin-gate-evidence.js";
import { buildGitCommitTool } from "./builtin-git-commit.js";
import { buildDescribeToolTool, buildListMcpServersTool, buildListToolsTool } from "./builtin-introspection.js";
import { MAX_TOOL_OUTPUT_CHARS, truncateOutput } from "./builtin-output.js";
import {
  buildBashOutputGetTool,
  buildProcessListTool,
  buildProcessLogsTool,
  buildProcessStopTool,
} from "./builtin-process-tools.js";
import { buildSearchSessionHistoryTool } from "./builtin-session-history.js";
import { buildBashTool } from "./builtin-shell-tool.js";
import { buildRetrieveToolResultTool } from "./builtin-tool-evidence.js";
import {
  buildCompactTool,
  buildEnterIdealTool,
  buildReadPilContextTool,
  buildTodoWriteTool,
} from "./builtin-turn-control.js";
import type { ToolRegistryOpts } from "./builtin-types.js";
import {
  buildAnalyzeImageTool,
  buildAskVisionProxyTool,
  buildListVisionCacheTool,
  buildVisionDoneTool,
} from "./builtin-vision.js";
import { buildDelegateTool, buildTaskTool } from "./builtin-worker-dispatch.js";
import { buildWorkerCapabilitiesTool, buildWorkerModelsTool } from "./builtin-worker-inventory.js";
import { buildGrepTool, buildReadFileTool } from "./builtin-workspace-read.js";
import { buildEditFileTool, buildWriteFileTool } from "./builtin-workspace-write.js";
import { registerContextLoader } from "./context-load.js";
import { registerNativeMuonroiTools } from "./native-tools.js";
import { registerNativeResearchTools } from "./research.js";
import { registerRunGateTool, resolveGateCatalog } from "./run-gate.js";
import { registerSkillTools } from "./skill-tools.js";
import { VISION_TOOL_NAMES } from "./vision-gate.js";
import { filterScopedWorkerTools } from "./worker-write-scope.js";

export { setLiveToolSet } from "./builtin-introspection.js";
export { isToolArtifactQuery, MAX_TOOL_OUTPUT_CHARS, truncateOutput };

export function createBuiltinTools(bash: BashTool, mode: AgentMode, opts?: ToolRegistryOpts): ToolSet {
  const ctx = createBuiltinToolContext(bash, mode, opts);
  const { tools, boundWriteScope, taskContext, gitSafetyKey } = ctx;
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
  registerNativeResearchTools(tools, mode, opts);

  tools.read_file = buildReadFileTool(ctx);
  tools.grep = buildGrepTool(ctx);
  tools.compact = buildCompactTool();

  if (opts?.readPilContext) {
    tools.read_pil_context = buildReadPilContextTool(opts);
  }
  // convene_council — agent-initiated multi-model council. The model calls this
  // when THIS request genuinely warrants a cross-provider debate (conflicting
  // design tradeoffs, high-stakes decision). The request is queued here; the
  // tool-engine consumes it from the outer restart loop, runs runCouncilV2 with
  // suppressPostDebate:true (which suppresses ALL hardcoded post-debate decision
  // surface — no card, no continuation), splices the synthesis into THIS tool's
  // tool_result, and restarts the step so the model reads the conclusion as the
  // result and continues. Registered only when the council is usable so the
  // model never calls a council that cannot convene.
  if (opts?.councilConfigured && opts.startCouncil) {
    tools.convene_council = buildBackgroundCouncilTool(opts);
  } else if (opts?.councilConfigured && opts.executionRole !== "orchestrator") {
    tools.convene_council = buildQueuedCouncilTool();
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
    tools.ask_user = buildAskUserTool(ctx, askUser);
  }

  tools.bash = buildBashTool(ctx);
  tools.bash_output_get = buildBashOutputGetTool();
  tools.process_logs = buildProcessLogsTool(ctx);
  tools.process_stop = buildProcessStopTool(ctx);
  tools.process_list = buildProcessListTool(ctx);

  // Agent mode gets write/edit/task/delegate tools
  if (mode === "agent" || opts?.executionRole === "orchestrator") {
    // Registration-time captures read by the task tool's executor routing.
    const runTaskFn = opts?.runTask;
    const runDelegationFn = opts?.runDelegation;
    tools.write_file = buildWriteFileTool(ctx);
    tools.edit_file = buildEditFileTool(ctx);
    tools.git_commit = buildGitCommitTool(ctx);

    if (opts?.runTask) {
      tools.task = buildTaskTool(ctx, runTaskFn, runDelegationFn);
    }

    if (opts?.consultParentSession) {
      const consultParentSession = opts.consultParentSession;
      tools.consult_parent_session = buildConsultParentSessionTool(consultParentSession);
    }

    if (opts?.runDelegation) {
      const runDelegation = opts.runDelegation;
      tools.delegate = buildDelegateTool(ctx, runDelegation);
    }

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

    if (opts?.listDelegations) {
      const listDelegations = opts.listDelegations;
      tools.delegation_list = buildDelegationListTool(listDelegations);
    }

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
    tools.enter_ideal = buildEnterIdealTool(enterIdeal);
  }

  // Vision proxy tools — only for text-only models (DeepSeek, etc.)
  if (opts?.modelId && needsVisionProxy(opts.modelId)) {
    const cwd = bash.getCwd();

    tools.analyze_image = buildAnalyzeImageTool(ctx, cwd);
    tools.ask_vision_proxy = buildAskVisionProxyTool(ctx, cwd);
    tools.vision_done = buildVisionDoneTool();
    tools.list_vision_cache = buildListVisionCacheTool();
  }

  tools.todo_write = buildTodoWriteTool();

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

  tools.list_mcp_servers = buildListMcpServersTool();
  tools.list_tools = buildListToolsTool(ctx);
  tools.describe_tool = buildDescribeToolTool(ctx);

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
