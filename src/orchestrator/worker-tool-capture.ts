// worker-tool-capture.ts — one job: persist what a durable job's tools did. Creates the worker's
// task context and evidence sinks, wraps tools so every execution (or failure) is saved to the
// job record before the result returns, and retains full bash output for the saved artifact.
// Moved from StreamRunner.setup; never imports stream-runner.ts.

import type { ToolSet } from "ai";
import { MAX_TOOL_ARTIFACT_CHARS, recordArtifact } from "../ee/artifact-cache.js";
import type { TaskRequest } from "../types/index";
import { observeShellReadiness } from "../utils/integration-health.js";
import { logger } from "../utils/logger.js";
import { saveDelegationToolResult } from "./delegations.js";
import { TaskContext } from "./task-context.js";

/** Durable tool-evidence capture for one worker. */
export function createWorkerToolCapture(
  request: TaskRequest,
  { childCwd, isExplore, isVerify }: { childCwd: string; isExplore: boolean; isVerify: boolean },
) {
  // Mirror the file-local `createTools` wrapper from orchestrator.ts —
  // pass modelId so registry can inject analyze_image/ask_vision_proxy for
  // text-only child models (needsVisionProxy).
  const taskContext = new TaskContext(
    crypto.randomUUID(),
    childCwd,
    [],
    false,
    isExplore ? "research" : isVerify ? "verify" : "orient",
  );
  const artifactFailure: { error?: string } = {};
  const fullBashArtifacts = new Map<string, string>();
  // run_gate host observations (out-of-scope effects); folded into the job result.
  const gateObservations: string[] = [];
  const reviewEvidence: import("../types/index.js").ReviewToolEvidence[] = [];
  const captureTools = (tools: ToolSet): ToolSet =>
    !request.artifactJobPath
      ? tools
      : Object.fromEntries(
          Object.entries(tools).map(([name, tool]) => {
            if (!tool.execute) return [name, tool];
            const execute = tool.execute;
            return [
              name,
              {
                ...tool,
                execute: async (input: any, context: any) => {
                  let result: unknown;
                  try {
                    result = await execute(input, context);
                  } catch (err) {
                    fullBashArtifacts.delete(context.toolCallId);
                    logger.file("warn", "orchestrator", "Background tool execution failed", {
                      tool: name,
                      error: String(err),
                    });
                    result = { success: false, error: err instanceof Error ? err.message : String(err) };
                    try {
                      await saveDelegationToolResult(request.artifactJobPath!, context.toolCallId, name, input, result);
                    } catch (persistError) {
                      artifactFailure.error = String(persistError);
                      logger.file("error", "orchestrator", "Background error artifact persistence failed", {
                        error: String(persistError),
                        tool: name,
                      });
                    }
                    throw err;
                  }
                  if (name === "bash") observeShellReadiness(input, result, childCwd);
                  const fullBash = fullBashArtifacts.get(context.toolCallId);
                  fullBashArtifacts.delete(context.toolCallId);
                  try {
                    await saveDelegationToolResult(
                      request.artifactJobPath!,
                      context.toolCallId,
                      name,
                      input,
                      fullBash ?? result,
                    );
                  } catch (err) {
                    artifactFailure.error = String(err);
                    logger.file("error", "orchestrator", "Background tool artifact persistence failed", {
                      tool: name,
                      error: String(err),
                    });
                    throw err;
                  }
                  return result;
                },
              },
            ];
          }),
        );
  const retainWorkerBashOutput = (id: string, output: string): boolean => {
    if (output.length > MAX_TOOL_ARTIFACT_CHARS) return false;
    if (request.artifactJobPath) fullBashArtifacts.set(id, output);
    recordArtifact(id, "bash", output);
    return true;
  };
  return { taskContext, artifactFailure, gateObservations, reviewEvidence, captureTools, retainWorkerBashOutput };
}
