/**
 * Flow state for a starting session: its active .muonroi-flow run (initSessionFlowRun, moved
 * from orchestrator.ts in Agent split phase 4) and the resume digest for cold start.
 *
 * On cold start with --session latest, .muonroi-flow/runs/<id>/state.md
 * is read BEFORE chat transcript. The Resume Digest section is injected
 * into the system prompt so the agent has full context without replaying
 * the entire conversation.
 *
 * Integration point: The orchestrator calls loadFlowResumeDigest(cwd)
 * after SessionStore.openSession() resolves session info, BEFORE
 * loadTranscript(). If a digest is returned, prepend it as:
 *   "[Flow State Resume]\n${digest}"
 *
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { bootstrapEEClient } from "../ee/intercept.js";
import { getSection } from "../flow/parser.js";
import { createRun, getActiveRunId, loadRun, setActiveRunId } from "../flow/run-manager.js";
import { ensureFlowDir, FLOW_DIR_NAME } from "../flow/scaffold.js";
import { logger } from "../utils/logger.js";

/**
 * Load the Resume Digest from the active run's state.md.
 *
 * Returns the digest content string, or null if:
 * - .muonroi-flow/ does not exist
 * - No active run is set
 * - Active run cannot be loaded
 * - Resume Digest section is empty or missing
 */
export async function loadFlowResumeDigest(cwd: string): Promise<string | null> {
  const flowDir = path.join(cwd, FLOW_DIR_NAME);

  // Check for .muonroi-flow/ directory
  try {
    await fs.access(flowDir);
  } catch {
    return null;
  }

  // Get active run ID
  const runId = await getActiveRunId(flowDir);
  if (!runId) return null;

  // Load run state
  const runState = await loadRun(flowDir, runId);
  if (!runState) return null;

  // Extract Resume Digest
  const digest = getSection(runState.state, "Resume Digest");
  if (!digest?.trim()) return null;

  return digest.trim();
}

/** Where a starting session's run id and digest go (Agent fields, written at call time). */
export interface SessionFlowRunHost {
  readonly bash: { getCwd(): string };
  _activeRunId: string | null;
  _resumeDigest: string | null;
}

/**
 * Initialize .muonroi-flow/ run for this session.
 * Fail-open: any error sets _activeRunId = null silently.
 */
export async function initSessionFlowRun(host: SessionFlowRunHost): Promise<void> {
  await bootstrapEEClient().catch(() => {});
  try {
    const flowDir = await ensureFlowDir(host.bash.getCwd());
    const existing = await getActiveRunId(flowDir);
    if (existing) {
      host._activeRunId = existing;
      return;
    }
    const run = await createRun(flowDir);
    await setActiveRunId(flowDir, run.id);
    host._activeRunId = run.id;
  } catch (err) {
    // Fail-open: the session runs without a flow run; say why instead of silently dropping it.
    logger.warn("orchestrator", "initSessionFlowRun: flow run setup failed; continuing without one", {
      cwd: host.bash.getCwd(),
      error: err instanceof Error ? err.message : String(err),
    });
    host._activeRunId = null;
  }

  // Load resume digest for PIL context injection (fail-open).
  try {
    host._resumeDigest = await loadFlowResumeDigest(host.bash.getCwd());
  } catch (err) {
    logger.warn("orchestrator", "initSessionFlowRun: resume digest load failed; starting without it", {
      cwd: host.bash.getCwd(),
      error: err instanceof Error ? err.message : String(err),
    });
    host._resumeDigest = null;
  }
}
