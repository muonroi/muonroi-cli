/**
 * The detached background worker (`--background-task-file`): load one persisted delegation job, boot
 * just enough for it (worker EE, catalog, cost attribution, the worker's own key), run it as a task —
 * with the foreground retry policy — or as a contract council, and record its terminal state (complete /
 * error) plus the SubagentStart / SubagentStop / TaskCompleted hooks on the job.
 */
import { bootstrapBackgroundWorkerEE } from "../../ee/intercept.js";
import { executeEventHooks } from "../../hooks/index.js";
import { normalizeModelId } from "../../models/registry.js";
import {
  completeDelegation,
  delegationFailureKind,
  failDelegation,
  loadDelegation,
  noteDelegationProgress,
} from "../../orchestrator/delegations";
import { Agent } from "../../orchestrator/orchestrator";
import { withStreamRetry } from "../../orchestrator/retry-stream.js";
import { resolveWorkerCacheSeedMode, workerPromptCacheSeed } from "../../orchestrator/worker-cache-seed.js";
import { hasOAuthForModel, resolveKeyForModel } from "../../providers/model-auth.js";
import { detectProviderForModel } from "../../providers/runtime.js";
import { setCostLogAttribution } from "../../usage/cost-log.js";
import { setLogHostContext } from "../../utils/log-context.js";
import { logger } from "../../utils/logger.js";
import { loadUserSettings } from "../../utils/settings";
import { reportRetryNotice, setRetryReporter } from "../../utils/visible-retry.js";
import { loadMainCatalog } from "./catalog-boot.js";
import { type CliOptions, stringOption } from "./run-config.js";

export async function runBackgroundDelegation(jobPath: string, options: CliOptions) {
  let output = "";
  let agent: Agent | undefined;
  let nativeTask: Awaited<ReturnType<typeof loadDelegation>> | undefined;
  let success = false;

  // The child is detached with stdio ignored, so a `[retry] …` notice (the
  // metered gate's provider rate-limit backoff, or the retry below) written to
  // stderr would vanish and a backing-off worker would look exactly like a hung
  // one. Route every notice into the job record instead — `delegation_list` and
  // `/jobs` then show what the worker is waiting on.
  setRetryReporter((message) => {
    noteDelegationProgress(jobPath, message).catch((err: unknown) => {
      console.error(
        `[delegation] failed to record progress in ${jobPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  });

  try {
    // Before anything can call getDefaultEEClient(): this branch skips the main boot's
    // EE config load and the Orchestrator's _initFlow bootstrap (persistSession:false).
    await bootstrapBackgroundWorkerEE();
    const delegation = await loadDelegation(jobPath);
    // Worker spend reaches only the cost log (persistSession=false); tag it so
    // `usage flow-metrics` attributes it exactly instead of by time window.
    setLogHostContext({ parentSessionId: delegation.parentSessionId, delegationId: delegation.id });
    setCostLogAttribution({ parentSessionId: delegation.parentSessionId, delegationId: delegation.id });
    // Record catalog failures on the job because detached workers have no stderr.
    await loadMainCatalog();
    if (delegation.kind === "task") {
      nativeTask = delegation;
      await executeEventHooks(
        {
          hook_event_name: "SubagentStart",
          agent_type: delegation.agent,
          description: delegation.description,
          session_id: delegation.parentSessionId,
          cwd: delegation.cwd,
        },
        delegation.cwd,
      ).catch((err: unknown) => {
        logger.warn("orchestrator", "Background SubagentStart hook failed", { error: String(err), jobPath });
      });
    }

    const explicitModel = delegation.modelId || stringOption(options.model) || delegation.model;
    const model = explicitModel ? normalizeModelId(explicitModel) : undefined;
    if (!model) throw new Error("Background worker model is missing; relaunch with an explicit catalog modelId.");
    const workerProviderId = detectProviderForModel(model);
    const baseURL = loadUserSettings().providers?.[workerProviderId]?.baseURL;

    // Resolve API key: explicit flag > legacy env/settings.apiKey > per-provider keychain
    // (matches the foreground flow — delegations were previously broken when the user
    // only had a per-provider key in the environment, e.g. deepseek.)
    let apiKey =
      process.env.MUONROI_BACKGROUND_PROVIDER === workerProviderId
        ? process.env.MUONROI_BACKGROUND_API_KEY || undefined
        : undefined;
    if (!apiKey) {
      const modelForResolve = model;
      const keychainKey = await resolveKeyForModel(modelForResolve);
      if (keychainKey) {
        apiKey = keychainKey;
      } else if (await hasOAuthForModel(modelForResolve)) {
        apiKey = "oauth";
      }
    }
    if (!apiKey) {
      throw new Error(
        "API key required. Set MUONROI_API_KEY, use --api-key, save it to ~/.muonroi-cli/user-settings.json, " +
          "or run 'muonroi-cli keys login <provider>' for subscription OAuth.",
      );
    }
    const maxToolRounds =
      parseInt(stringOption(options.maxToolRounds) || String(delegation.maxToolRounds), 10) || delegation.maxToolRounds;
    agent = new Agent(apiKey, baseURL, model, maxToolRounds, {
      persistSession: false,
      // No session to hash for the OpenAI promptCacheKey: stand in a host seed (kill switch: =off).
      promptCacheSeed: workerPromptCacheSeed({
        mode: resolveWorkerCacheSeedMode(process.env.MUONROI_WORKER_CACHE_SEED),
        parentSessionId: delegation.parentSessionId,
        model,
        delegationId: delegation.id,
      }),
      batchApi: Boolean(delegation.batchApi ?? options.batchApi === true),
      sandboxMode: delegation.sandboxMode,
      sandboxSettings: delegation.sandboxSettings,
      executionRole: delegation.kind === "council" ? "infrastructure" : "worker",
      authMode:
        process.env.MUONROI_BACKGROUND_PROVIDER === workerProviderId &&
        process.env.MUONROI_BACKGROUND_AUTH_MODE === "api-key"
          ? "api-key"
          : undefined,
      reasoningEffort: delegation.reasoningEffort,
      permissionMode: delegation.permissionMode ?? "safe",
    });
    const childAgent = agent;
    if (delegation.kind === "council") {
      if (!delegation.council) throw new Error("Background council is missing its explicit brief.");
      const brief = delegation.council;
      const { councilBriefRunOptions } = await import("../../orchestrator/delegations.js");
      let councilError = "";
      let evidenceError: unknown;
      for await (const chunk of childAgent.runCouncilV2(
        `${brief.topic}\n\nReason: ${brief.reason}\n\nContext:\n${brief.context}`,
        {
          infrastructure: true,
          skipClarification: true,
          skipPil: true,
          suppressPreDebateCards: true,
          suppressPostDebate: true,
          returnOnly: true,
          ...councilBriefRunOptions(brief),
          onCouncilRecord: async (record) => {
            try {
              const { saveDelegationCouncilTrace } = await import("../../orchestrator/delegations.js");
              await saveDelegationCouncilTrace(jobPath, record);
            } catch (err) {
              evidenceError = err;
              logger.error("orchestrator", "Failed to persist detached council participant trace", {
                jobPath,
                error: String(err),
              });
              throw err;
            }
          },
          onCouncilToolResult: async (result) => {
            try {
              const { saveDelegationToolResult } = await import("../../orchestrator/delegations.js");
              await saveDelegationToolResult(jobPath, result.toolCallId, result.toolName, result.input, result.output, {
                modelId: result.modelId,
                phase: result.phase,
              });
            } catch (err) {
              evidenceError = err;
              logger.error("orchestrator", "Failed to persist detached council tool evidence", {
                jobPath,
                toolCallId: result.toolCallId,
                error: String(err),
              });
              throw err;
            }
          },
        },
      )) {
        if (chunk.type === "error") councilError = chunk.content ?? "Council failed.";
      }
      output = childAgent.getCouncilSynthesis()?.trim() ?? "";
      if (evidenceError) throw evidenceError;
      if (councilError || !output)
        throw new Error(councilError || "Council returned an empty synthesis; no advice was saved as successful.");
      await completeDelegation(jobPath, output);
      success = true;
      return;
    }
    // Same retry wrapper the foreground `task` tool uses (orchestrator runTask).
    // The child used to call runTaskRequest bare, so the transient errors it
    // re-throws (a 429 or a dropped socket before any output) ended the job on
    // the FIRST occurrence. Rate limits get the long, time-budgeted schedule;
    // one the metered gate already waited out is non-transient and not stacked.
    let provider: string | undefined;
    try {
      provider = detectProviderForModel(childAgent.getModel());
    } catch {
      provider = undefined; // Only names the account in the exhausted error text.
    }
    const result = await withStreamRetry(
      () =>
        childAgent.runTaskRequest(
          {
            agent: delegation.agent,
            description: delegation.description,
            prompt: delegation.prompt,
            maxToolRounds: delegation.maxToolRounds,
            modelId: delegation.modelId,
            reasoningEffort: delegation.reasoningEffort,
            allowedMcpTools: delegation.allowedMcpTools,
            writeScope: delegation.writeScope,
            reviewOf: delegation.reviewOf,
            artifactJobPath: jobPath,
          },
          (detail) => {
            noteDelegationProgress(jobPath, detail).catch((err: unknown) => {
              logger.warn("orchestrator", "Background task progress write failed", { error: String(err), jobPath });
            });
          },
        ),
      {
        provider,
        onRetry: (info) =>
          reportRetryNotice(
            `[retry] ${info.errorMessage.slice(0, 80)} — waiting ${Math.ceil(info.nextDelayMs / 1000)}s before ` +
              `attempt ${info.attempt + 1}/${info.maxAttempts}`,
          ),
      },
    );

    output = (result.output || "").trim();

    if (!result.success) {
      const failure = result.output || result.error || "Background delegation failed.";
      await failDelegation(jobPath, failure, output, {
        failureKind: result.failureKind ?? delegationFailureKind(failure),
      });
      return;
    }

    await completeDelegation(jobPath, output, result.task?.summary, result.reviewEvidence);
    success = true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await failDelegation(jobPath, msg, output, { failureKind: delegationFailureKind(err) });
    } catch (persistError: unknown) {
      logger.error("orchestrator", "Failed to persist background task failure", {
        jobPath,
        error: String(persistError),
      });
    }
    process.exitCode = 1;
  } finally {
    if (nativeTask) {
      for (const hook_event_name of ["SubagentStop", "TaskCompleted"] as const) {
        await executeEventHooks(
          {
            hook_event_name,
            agent_type: nativeTask.agent,
            description: nativeTask.description,
            success,
            session_id: nativeTask.parentSessionId,
            cwd: nativeTask.cwd,
          },
          nativeTask.cwd,
        ).catch((err: unknown) => {
          logger.warn("orchestrator", "Background task completion hook failed", {
            error: String(err),
            jobPath,
            hook_event_name,
          });
        });
      }
    }
    setRetryReporter(null);
    await agent?.cleanup();
  }
}
