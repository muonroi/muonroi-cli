// worker-context-fit.ts — one job: measure a worker request against the model's context window
// and the metered gate's input line, and compact it to fit (StreamRunner.runStream).

import type { ModelMessage } from "ai";
import { recordArtifact } from "../ee/artifact-cache.js";
import { getDefaultEEClient } from "../ee/intercept.js";
import { analyzePrompt, armedThrowCeilingTokens } from "../providers/model-gate.js";
import { logger } from "../utils/logger.js";
import { assertRequestFitsContext, createPromptMeasurer, recordPreparedRequest } from "./prompt-breakdown.js";
import { recordCompaction, recordElision } from "./session-experience.js";
import { noteElidedForCap } from "./sub-agent-cap.js";
import { fitSubAgentMessagesToCeiling } from "./subagent-compactor.js";
import type { WorkerCallEnv } from "./worker-call-state.js";

/**
 * Fraction of the gate's armed throw line at which a worker request is
 * compacted to fit (fitSubAgentMessagesToCeiling). Measured in the gate's own
 * units, so the margin only covers ModelMessage→provider-prompt conversion
 * differences; it does not lower the line itself.
 */
const GATE_FIT_RATIO = 0.9;

export interface WorkerContextFit {
  /** Record the prepared request (when a step number is given) and throw if it cannot fit the window. */
  checkChildContext(messages: readonly ModelMessage[], stepNumber?: number): void;
  /** Artifact sink for results the compactor elides at `stepNumber`. */
  makePersistSubArtifact(
    stepNumber: number,
  ): (toolCallId: string, toolName: string, fullContent: string, reason: string, summary?: string) => void;
  /** Compact `messages` harder when they near the gate's armed input line. */
  fitToGateCeiling(messages: ModelMessage[], stepNumber: number): ModelMessage[];
}

export async function createWorkerContextFit(env: WorkerCallEnv): Promise<WorkerContextFit> {
  const {
    deps,
    prepared,
    childRuntime,
    childSystem,
    taskContext,
    subCallId,
    childOutputBudget,
    reservedOutputTokens,
    compactKeepLast,
    toolsForCall,
  } = env;
  const measureChildPrompt = await createPromptMeasurer(childSystem, toolsForCall);
  const checkChildContext = (messages: readonly ModelMessage[], stepNumber?: number) => {
    const measured = { ...measureChildPrompt(messages), ...taskContext.measurements(messages) };
    if (stepNumber !== undefined)
      recordPreparedRequest(
        {
          sessionId: deps.getSessionId(),
          modelId: childRuntime.modelId,
          callId: subCallId,
          stepNumber,
          contextWindowTokens: childRuntime.modelInfo?.contextWindow ?? 0,
          reservedOutputTokens: childOutputBudget.maxOutputTokens,
          contextStage: taskContext.enabled ? taskContext.snapshot().stage : undefined,
          contextStageSource: taskContext.enabled ? taskContext.selectionSource : undefined,
        },
        measured,
        measureChildPrompt.toolSchemas,
      );
    assertRequestFitsContext(
      measured.estimatedInputTokens,
      childRuntime.modelInfo?.contextWindow ?? 0,
      reservedOutputTokens,
    );
  };
  // Elided tool results go to the local artifact cache (+ EE) so
  // retrieve_tool_result / ee_query can rehydrate them after compaction.
  const makePersistSubArtifact =
    (stepNumber: number) =>
    (toolCallId: string, toolName: string, fullContent: string, reason: string, summary?: string) => {
      // Local-first durable cache so ee_query rehydrates even when EE is down.
      recordArtifact(toolCallId, toolName, fullContent);
      recordElision(toolCallId, toolName, fullContent.length, stepNumber, summary);
      try {
        getDefaultEEClient()
          .extract(
            {
              transcript: fullContent.slice(0, 4000),
              projectPath: process.cwd(),
              meta: { source: "tool-artifact", toolCallId, toolName, reason, summary },
            },
            AbortSignal.timeout(600),
          )
          .catch((err: unknown) =>
            // Fail-open: the local artifact cache above already holds the content.
            logger.debug("orchestrator", "Sub-agent tool-artifact EE extract failed", {
              toolCallId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
      } catch (err) {
        logger.debug("orchestrator", "Sub-agent tool-artifact EE extract threw", {
          toolCallId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
  // Ceiling fit — the metered gate throws on a worker request above its armed
  // input line (subagent/vision stages). The B3 pass below is a COST pass and
  // keeps keep-verbatim results and tail reasoning at any size, so a long
  // worker could reach the line and fail outright (gentle-violet-panda,
  // session 4edc02516a92: est 105,939 > 100,000). Measure every request in the
  // gate's own units and, above GATE_FIT_RATIO of the line, compact harder
  // first. The gate is unchanged and still throws if nothing fits.
  const gateThrowAt = armedThrowCeilingTokens(prepared.agentKey === "vision" ? "vision" : "subagent");
  const gateFitBudget = gateThrowAt === null ? 0 : Math.floor(gateThrowAt * GATE_FIT_RATIO);
  const measureGateTokens = (messages: ReadonlyArray<ModelMessage>): number =>
    analyzePrompt([{ role: "system", content: childSystem }, ...messages]).estInputTokens;
  const fitToGateCeiling = (messages: ModelMessage[], stepNumber: number): ModelMessage[] => {
    if (gateFitBudget <= 0) return messages;
    const fit = fitSubAgentMessagesToCeiling(messages, {
      budgetTokens: gateFitBudget,
      measureTokens: measureGateTokens,
      compactor: {
        keepLastTurns: compactKeepLast,
        persistArtifact: makePersistSubArtifact(stepNumber),
        onElide: (ids) => {
          noteElidedForCap(prepared.subAgentCapState, ids);
          deps.getCrossTurnDedup()?.noteElided(ids);
        },
      },
    });
    if (fit.level === 0) return messages;
    recordCompaction(stepNumber);
    logger.file(fit.fitted ? "info" : "warn", "orchestrator", "Worker prompt compacted to fit the input ceiling", {
      callId: subCallId,
      artifactJobPath: prepared.request.artifactJobPath,
      stepNumber,
      level: fit.level,
      estBefore: fit.estBefore,
      estAfter: fit.estAfter,
      budget: gateFitBudget,
      throwAt: gateThrowAt,
      fitted: fit.fitted,
    });
    return fit.messages;
  };
  return { checkChildContext, makePersistSubArtifact, fitToGateCeiling };
}
