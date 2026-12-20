/**
 * hooks/use-turn-session-state.ts — one job: own per-turn and per-session state: the live tool calls and
 * the open tool group, the resolvers of the cards that block a turn (tool-loop cap, safety override,
 * ask_user), the todo snapshot, and the session identity (title, id, session tree).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useMemo, useRef, useState } from "react";
import type { ChatEntry, TaskListSnapshot, ToolCall } from "../../../types/index";
import type { SafetyOverrideVerdict } from "../../../orchestrator/safety-askcard.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface TurnSessionStateParams {
  agent: Agent;
  messages: ChatEntry[];
}

export function useTurnSessionState(params: TurnSessionStateParams) {
  const { agent, messages } = params;
  const [activeToolCalls, setActiveToolCalls] = useState<ToolCall[]>([]);
  // ID of the in-progress ToolGroup entry (Claude-style grouping). Non-null while
  // the assistant is in a tool-calling streak; cleared when text arrives or the
  // stream ends so the next streak opens a fresh group.
  const currentToolGroupIdRef = useRef<string | null>(null);
  // Pending resolvers for tool-loop-cap askcards. Keyed by questionId; populated
  // by setToolLoopCapHandler, drained by the askcard answer/cancel branches.
  const toolLoopCapResolversRef = useRef<Map<string, (verdict: "continue" | "stop") => void>>(new Map());

  // Pending resolvers for safety-override askcards. Keyed by questionId; populated
  // by setSafetyOverrideHandler, drained by the askcard answer/cancel branches.
  const safetyOverrideResolversRef = useRef<Map<string, (verdict: SafetyOverrideVerdict) => void>>(new Map());
  // Pending resolvers for ask_user askcards (the model-callable ask_user tool).
  // Keyed by questionId; populated by setAskUserHandler, drained by the askcard
  // answer/cancel branches. Resolve value = the human's answer string.
  const askUserResolversRef = useRef<Map<string, (answer: string) => void>>(new Map());
  // Current todo snapshot (Claude-style sticky checklist). Updated by
  // `task_list_update` chunks emitted after every `todo_write` tool call.
  // Auto-hides ~2s after 100% completion so the panel doesn't linger.
  const [taskListSnapshot, setTaskListSnapshot] = useState<TaskListSnapshot | null>(() => agent.getLastTodoSnapshot());
  const taskListClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sessionTitle, setSessionTitle] = useState<string | null>(() => agent.getSessionTitle());
  const [sessionId, setSessionId] = useState<string | null>(() => agent.getSessionId());
  // Session tree (root + rotation/sub-agent descendants) for the rail's
  // "Sessions" block. Recomputed when the visible transcript or session id
  // changes — sub-sessions are spawned/absorbed across turns, so message.length
  // is the cheapest signal that the tree may have grown. getSessionTree() never
  // throws (internal try/catch → []).
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId + messages.length are intentional recompute signals (getSessionTree reads the current session internally)
  const sessionTree = useMemo(() => agent.getSessionTree(), [agent, sessionId, messages.length]);
  return {
    activeToolCalls,
    setActiveToolCalls,
    currentToolGroupIdRef,
    toolLoopCapResolversRef,
    safetyOverrideResolversRef,
    askUserResolversRef,
    taskListSnapshot,
    setTaskListSnapshot,
    taskListClearTimerRef,
    sessionTitle,
    setSessionTitle,
    sessionId,
    setSessionId,
    sessionTree,
  };
}
