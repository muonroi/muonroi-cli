/**
 * One job: answer a sub-session's question with one LLM call grounded in its parent
 * session's transcript (the `consult_parent_session` tool). Moved from orchestrator.ts
 * (Agent split phase 3); the session, store and turn controller are read through the
 * host at call time.
 */

import { resolveModelRuntime, resolveTemperatureParam } from "../providers/runtime.js";
import type { SessionStore } from "../storage/index.js";
import type { SessionInfo } from "../types/index";
import { combineAbortSignals } from "./tool-utils";

/** The Agent state a consult reads (late-bound). */
export interface ConsultParentHost {
  readonly session: SessionInfo | null;
  readonly sessionStore: SessionStore | null;
  readonly abortController: AbortController | null;
}

export async function consultParentSession(host: ConsultParentHost, question: string): Promise<string> {
  if (!host.session) {
    return "No active session found to consult.";
  }
  const { getDatabase } = await import("../storage/db.js");
  const db = getDatabase();
  const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(host.session.id) as
    | { parent_session_id: string | null }
    | undefined;
  if (!row?.parent_session_id) {
    return "No parent session found to consult.";
  }
  const parentSessionId = row.parent_session_id;

  const { loadTranscriptState } = await import("../storage/transcript.js");
  const parentState = loadTranscriptState(parentSessionId);

  const { serializeConversation } = await import("./compaction.js");
  const serializedParent = serializeConversation(parentState.messages);

  const systemPrompt =
    `You are the Main Session of an AI coding assistant.\n` +
    `A child sub-session has been spawned to execute a sub-task and is requesting your advice/guidance.\n` +
    `Below is your conversation history (Main Session Context):\n\n` +
    `${serializedParent}\n\n` +
    `Provide clear, actionable guidance to resolve the child's query.`;

  const { generateTextStreamed } = await import("../providers/streamed-generate.js");
  const modelId = host.sessionStore?.getRequiredSession(parentSessionId).model;
  if (!modelId) throw new Error(`Parent session model is unavailable: ${parentSessionId}`);
  const runtime = resolveModelRuntime(modelId);

  // Stream + collect (NOT generateText): codex/oauth 400s non-stream requests.
  const result = await generateTextStreamed({
    model: runtime.model,
    system: systemPrompt,
    prompt: `Child Sub-session is stuck. Question:\n${question}`,
    abortSignal: combineAbortSignals(host.abortController?.signal, AbortSignal.timeout(30_000)),
    ...resolveTemperatureParam(runtime, 0.2),
    ...(runtime.providerOptions ? { providerOptions: runtime.providerOptions } : {}),
  });

  return result.text;
}
