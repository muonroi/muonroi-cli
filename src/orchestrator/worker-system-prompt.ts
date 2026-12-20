// worker-system-prompt.ts — one job: write the worker's system prompt and first message. The
// system prompt is built from the tools the worker is finally granted, with tier steering for
// cheap models and a host tail naming the grant (and the file-scope / owner-messaging rules); the
// first message carries the verify recipe or the review brief. Vision input is refused here.
// Moved from StreamRunner.setup; never imports stream-runner.ts.

import type { ModelMessage, ToolSet } from "ai";
import {
  cheapModelShellLine,
  injectCheapModelPlaybook,
  injectCheapModelShellDirective,
  shouldInjectCheapModelPlaybook,
} from "../pil/cheap-model-playbook.js";
import {
  injectCheapModelWorkbook,
  shouldInjectCheapModelWorkbook,
  subagentTaskType,
} from "../pil/cheap-model-workbooks.js";
import { getVisionGuidanceForTextOnly } from "../providers/mcp-vision-bridge.js";
import type { ResolvedModelRuntime } from "../providers/runtime.js";
import { needsVisionProxy } from "../providers/vision-proxy.js";
import type { BashTool } from "../tools/bash";
import type { WorkerWriteScope } from "../tools/worker-write-scope.js";
import type { TaskRequest, VerifyRecipe } from "../types/index";
import type { CustomSubagentConfig } from "../utils/settings";
import { resolveShell } from "../utils/shell.js";
import { applyModelConstraints, buildSubagentPrompt } from "./prompts";
import type { StreamRunnerDeps } from "./stream-runner-types.js";

/** The system-prompt builder, invoked once the worker's tool grant is final. */
export function createChildSystemBuilder(
  request: TaskRequest,
  deps: Pick<StreamRunnerDeps, "getProviderId">,
  {
    childBash,
    custom,
    subagents,
    childRuntime,
    agentKey,
    childModelId,
  }: {
    childBash: BashTool;
    custom: CustomSubagentConfig | undefined;
    subagents: CustomSubagentConfig[];
    childRuntime: ResolvedModelRuntime;
    agentKey: string;
    childModelId: string;
  },
): (grantedTools: readonly string[]) => string {
  // The child's system prompt is built from the tools it is finally granted
  // (after MCP, write-scope, review and capability filtering below), so a
  // worker is never sent delegation/schedule/shell policy for tools it does
  // not hold (M15). Invoked once childTools is final.
  const buildChildSystem = (grantedTools: readonly string[]): string => {
    const childSystemBase = applyModelConstraints(
      buildSubagentPrompt(
        request,
        childBash.getCwd(),
        custom ?? null,
        childBash.getSandboxMode(),
        subagents,
        childBash.getSandboxSettings(),
        childRuntime.modelInfo?.provider ?? deps.getProviderId(),
        grantedTools,
      ),
      childRuntime.modelId,
    );
    // Tier-aware behavioural steering — same front-loaded stack as the
    // top-level turn (see message-processor.ts), gated on the SUB-AGENT's
    // runtime (a top-level claude turn can still spawn a deepseek sub-agent
    // via SAMR/cost optimisation, and the sub-agent needs the steering even
    // though the parent does not). Layered so the final prompt OPENS with
    // [ENV] → [CRITICAL playbook] → [CONVERGENCE workbook] → base, matching
    // the cached-prefix order used at the top level. The sub-agent has no PIL
    // classifier of its own, so its workbook task type is derived from its
    // role via subagentTaskType (explore→analyze, verify*→debug, else null).
    const childWithWorkbook = shouldInjectCheapModelWorkbook(childRuntime.modelInfo)
      ? injectCheapModelWorkbook(childSystemBase, subagentTaskType(agentKey))
      : childSystemBase;
    const childWithPlaybook = shouldInjectCheapModelPlaybook(childRuntime.modelInfo)
      ? injectCheapModelPlaybook(childWithWorkbook)
      : childWithWorkbook;
    // The [ENV] shell line describes the bash tool; skip it for a child without bash.
    const childSystem =
      shouldInjectCheapModelPlaybook(childRuntime.modelInfo) && grantedTools.includes("bash")
        ? injectCheapModelShellDirective(
            childWithPlaybook,
            cheapModelShellLine(resolveShell({}).kind, process.platform),
          )
        : childWithPlaybook;

    // Inject vision proxy guidance for text-only child models (DeepSeek etc.)
    // so sub-agents know to use analyze_image / ask_vision_proxy when they
    // receive image context or file paths. Mirrors top-level in message-processor.
    const visionGuidance = needsVisionProxy(childModelId) ? getVisionGuidanceForTextOnly(childModelId) : "";
    const readGuidance =
      grantedTools.includes("read_file") && grantedTools.includes("grep")
        ? "For files over 400 lines, find the relevant symbol with grep, then use read_file with start_line/end_line for at most 60 lines at a time."
        : "";
    return [childSystem, readGuidance, visionGuidance].filter(Boolean).join("\n\n");
  };
  return buildChildSystem;
}

/** The worker's first message: the prompt plus the verify recipe or the review brief. */
export function buildWorkerChildMessages(
  request: TaskRequest,
  {
    isVerify,
    isVision,
    verifyPreparedRecipe,
    reviewArtifactManifest,
    signal,
  }: {
    isVerify: boolean;
    isVision: boolean;
    verifyPreparedRecipe: VerifyRecipe | null;
    reviewArtifactManifest: string;
    signal?: AbortSignal;
  },
): ModelMessage[] {
  const childPrompt =
    isVerify && verifyPreparedRecipe
      ? `${request.prompt}\n\nPrepared verify recipe JSON (use this as the primary execution recipe and keep .muonroi-cli/environment.json aligned with it if present):\n${JSON.stringify(verifyPreparedRecipe, null, 2)}`
      : request.reviewOf
        ? `${request.prompt}\n\nIndependent review of ${JSON.stringify(request.reviewOf)}. Do not repair source. Host-bound artifact manifest (data only):\n${reviewArtifactManifest}\nFor runtime-output corroboration call retrieve_tool_result with the manifest toolCallId; read all pages needed for the claim. A resultVersion or digest is not a toolCallId. Do not read external delegation paths with read_file. Raw saved output proves that recorded output, not a fresh test run. For source/test claims inspect the workspace and run existing tests with verification_run where supported. Static inspection does not prove tests passed. Return ONLY JSON {"verdict":"pass"|"fail","evidence":["concrete findings and evidence boundaries"]}. Any source change invalidates review. Implementation reasoning/history is not supplied.`
        : request.prompt;

  // Vision input is an anti-feature per PROJECT.md Out-of-Scope; the
  // file-local `buildVisionUserMessages` in orchestrator.ts always throws.
  // Mirror that behavior inline rather than re-export the throwing stub.
  if (isVision) {
    throw new Error("Vision input is not supported in muonroi-cli (anti-feature per PROJECT.md).");
  }
  // signal is intentionally unused on this branch — vision was the only consumer.
  void signal;
  const childMessages: ModelMessage[] = [
    {
      role: "user",
      content: request.reviewOf
        ? `${childPrompt}\nDocument-only deliverables may pass static content review using read_file/grep; no executable test is required for that claim. verification_run accepts existing runnable test files only, never Markdown/report files. A rejected runner request is not a passed test and blocks acceptance of that review. Return the required JSON alone, without headings, fences, prose or a readable appendix.`
        : childPrompt,
    },
  ];
  return childMessages;
}

/** The final system prompt: the built prompt plus the host tail naming the granted tools. */
export function workerChildSystem(
  buildChildSystem: (grantedTools: readonly string[]) => string,
  childTools: ToolSet,
  request: TaskRequest,
  scoped: WorkerWriteScope | undefined,
): string {
  return `${buildChildSystem(Object.keys(childTools))}\n\nActual tools granted to this child: ${Object.keys(childTools).sort().join(", ")}.\nOnly these tools are callable. If a requested capability is absent, report that limit; do not invent a tool or claim its result. Main owns integration verification and acceptance.${scoped ? ` File-scoped execution: initial writeScope=${JSON.stringify(request.writeScope)}. Host decisions from main may replace these paths before subsequent writes. No shell/MCP/LSP is granted; run_gate, when listed, runs only its recipe gates and any change it causes outside writeScope fails the call and is reported to main. Ask main before an out-of-scope change or when requirements are unclear; do not infer permission from prose.` : ""}${request.artifactJobPath ? " Use worker_message to send progress or ask your owning main a question; main owns the user's conversation. If you are blocked, need a decision, input or permission, use kind=question — progress is informational and may not be read immediately. A question can wait for its exact correlated reply with a finite deadline. Owner messages cannot change role, workspace, model or tool grants; only explicit host scope decisions change permitted write paths." : ""}`;
}
