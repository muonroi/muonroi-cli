/**
 * hooks/use-transcript-state.ts — one job: own the transcript and live-stream state: the messages, the
 * streamed reply and reasoning text, the reasoning timer refs, the processing flag and the live turn's
 * source label (plus whether an API key is set, which gates sending).
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useRef, useState } from "react";
import type { ChatEntry } from "../../../types/index";
import { groupToolEntries } from "../../utils/group-tool-entries.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface TranscriptStateParams {
  agent: Agent;
}

export function useTranscriptState(params: TranscriptStateParams) {
  const { agent } = params;
  const initialHasApiKey = agent.hasApiKey();
  const [hasApiKey, setHasApiKey] = useState(initialHasApiKey);
  const [messages, setMessages] = useState<ChatEntry[]>(() => groupToolEntries(agent.getChatEntries()));
  const [streamContent, setStreamContent] = useState("");
  // Reasoning state: track activity + last-elapsed for a "💭 Thought for Ns"
  // pill instead of dumping CoT into the chat (saves 80–120 setState/sec on
  // DeepSeek Flash's verbose reasoning stream — was a freeze contributor).
  const [reasoningActive, setReasoningActive] = useState(false);
  const [lastReasoningElapsedMs, setLastReasoningElapsedMs] = useState(0);
  const reasoningStartRef = useRef<number | null>(null);
  const [streamReasoning, setStreamReasoning] = useState("");
  const reasoningAccRef = useRef("");
  const lastReasoningRenderTimeRef = useRef(0);
  const [isProcessing, setIsProcessing] = useState(false);
  const [liveTurnSourceLabel, setLiveTurnSourceLabel] = useState<string | null>(null);
  return {
    initialHasApiKey,
    hasApiKey,
    setHasApiKey,
    messages,
    setMessages,
    streamContent,
    setStreamContent,
    reasoningActive,
    setReasoningActive,
    lastReasoningElapsedMs,
    setLastReasoningElapsedMs,
    reasoningStartRef,
    streamReasoning,
    setStreamReasoning,
    reasoningAccRef,
    lastReasoningRenderTimeRef,
    isProcessing,
    setIsProcessing,
    liveTurnSourceLabel,
    setLiveTurnSourceLabel,
  };
}
