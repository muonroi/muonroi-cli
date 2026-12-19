/**
 * flows/scaffold.ts — one job: run one /init scaffold attempt from the init-new form's answers
 * (scaffold the project, report progress into the form, and on success hand the continuation prompt to the
 * agent).
 */
import type { RefObject } from "react";
import type { InitNewFormState } from "../../components/init-new-form-card.js";
import type { LiveUpdate } from "../../live-state.js";
import { writeScaffoldCheckpoint } from "../../../flow/scaffold-checkpoint.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { buildIdealContinuationPrompt } from "../../../scaffold/continuation-prompt.js";
import { initNewProject } from "../../../scaffold/init-new.js";
import { logUIInteraction } from "../../../storage/index.js";

export interface ScaffoldCtx {
  agent: Agent;
  originalIdealPromptRef: RefObject<string | null>;
  processMessageRef: RefObject<
    (text: string, displayText?: string, internalActivity?: boolean | "autopilot") => Promise<void> | void
  >;
  setInitNewForm: (update: LiveUpdate<InitNewFormState | null>) => void;
}

export async function runScaffoldAttemptFlow(
  replayInputs: NonNullable<InitNewFormState["replayInputs"]>,
  ctx: ScaffoldCtx,
): Promise<void> {
  const { agent, originalIdealPromptRef, processMessageRef, setInitNewForm } = ctx;
  const sessionId = agent.getSessionId() ?? undefined;
  const runId = sessionId ?? `manual-${Date.now()}`;
  const cwd = process.cwd();
  setInitNewForm((s) =>
    s
      ? {
          ...s,
          step: "running",
          progressMessage: "dotnet new — scaffolding template…",
          replayInputs,
          checkpointRunId: runId,
          errorRetryable: false,
          resultMessage: null,
        }
      : s,
  );
  logUIInteraction(sessionId, {
    subtype: "init_new_submitted",
    data: {
      projectName: replayInputs.projectName,
      feStack: replayInputs.feStack,
      bbTemplate: replayInputs.bbTemplate?.shortName ?? replayInputs.bbTemplate?.nugetId ?? null,
      packageCount: replayInputs.eePackages?.length ?? 0,
    },
  });
  await writeScaffoldCheckpoint(cwd, runId, {
    status: "submitted",
    inputs: replayInputs,
    originalPrompt: originalIdealPromptRef.current ?? null,
  }).catch(() => {});

  try {
    const result = await initNewProject({
      projectName: replayInputs.projectName,
      feStack: replayInputs.feStack,
      bbTemplate: replayInputs.bbTemplate,
      eePackages: replayInputs.eePackages,
      commercial: replayInputs.commercial,
      onPackageProgress: (info) => {
        const verb = info.status === "start" ? "Adding" : info.status === "ok" ? "Added" : "Failed";
        setInitNewForm((s) =>
          s ? { ...s, progressMessage: `[${info.index}/${info.total}] ${verb} package ${info.pkgId}…` } : s,
        );
      },
    });
    logUIInteraction(sessionId, {
      subtype: "init_new_result",
      data: {
        outcome: "done",
        message: `Created: ${result.projectDir}`,
        usedDotnetTemplate: result.usedDotnetTemplate,
      },
    });
    await writeScaffoldCheckpoint(cwd, runId, {
      status: "done",
      inputs: replayInputs,
      projectDir: result.projectDir,
      originalPrompt: originalIdealPromptRef.current ?? null,
    }).catch(() => {});

    const templateName = replayInputs.bbTemplate?.nugetId ?? null;
    const originalPrompt = originalIdealPromptRef.current;
    setInitNewForm((s) =>
      s
        ? {
            ...s,
            step: "done",
            resultMessage: originalPrompt
              ? `Created: ${result.projectDir}`
              : `Created: ${result.projectDir}\n(project scaffolded — start a new prompt to continue)`,
            scaffoldedTemplate: templateName ?? undefined,
            scaffoldedCoverage: result.usedDotnetTemplate ? "full" : "partial",
          }
        : s,
    );
    if (originalPrompt) {
      setTimeout(() => {
        try {
          agent.setCwd(result.projectDir);
        } catch (_) {}
        const tplLabel = templateName ?? "bb-template";
        const continuationPrompt = buildIdealContinuationPrompt({
          originalPrompt,
          projectDir: result.projectDir,
          templateName: tplLabel,
        });
        logUIInteraction(sessionId, {
          subtype: "init_new_resume",
          data: { projectDir: result.projectDir, templateName: tplLabel, originalPrompt },
        });
        originalIdealPromptRef.current = null;
        setInitNewForm(null);
        void processMessageRef.current(continuationPrompt, "(resuming /ideal in scaffolded project)");
      }, 500);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logUIInteraction(sessionId, {
      subtype: "init_new_result",
      data: { outcome: "error", message: msg },
    });
    await writeScaffoldCheckpoint(cwd, runId, {
      status: "error",
      inputs: replayInputs,
      errorMessage: msg,
      originalPrompt: originalIdealPromptRef.current ?? null,
    }).catch(() => {});
    setInitNewForm((s) =>
      s
        ? {
            ...s,
            step: "error",
            resultMessage: msg,
            errorRetryable: true,
            replayInputs,
            checkpointRunId: runId,
          }
        : s,
    );
  }
}
