/**
 * hooks/use-runtime-wiring.ts — one job: wire the TUI to its runtime at mount: the renderer, the
 * status-bar seed + subscriptions, the agent-mode frame capture and the fd4 input bridge.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useRenderer } from "@opentui/react";
import { useEffect, useMemo } from "react";
import { statusBarStore, wireStatusBar } from "../../../state/status-bar-store.js";
import { useAgentInputBridge, type AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type { Agent } from "../../../orchestrator/orchestrator.js";

export interface RuntimeWiringParams {
  agent: Agent;
}

export function useRuntimeWiring(params: RuntimeWiringParams) {
  const { agent } = params;
  const renderer = useRenderer();
  // Set initial status bar values synchronously before first render
  useMemo(() => {
    statusBarStore.setState({
      provider: agent.getProviderId(),
      model: agent.getModel(),
      permission_mode: agent.effectivePermissionMode,
    });
  }, [agent.getModel, agent.getProviderId, agent.effectivePermissionMode]);
  // Wire status bar subscriptions once at boot (Plan 06)
  useEffect(
    () =>
      wireStatusBar(
        agent.getExecutionRole() === "orchestrator"
          ? () => ({ provider: agent.getProviderId(), model: agent.getModel() })
          : undefined,
      ),
    [agent],
  );

  // Agent-mode: wire addPostProcessFn so each renderer pass triggers a registry
  // snapshot → LiveFrame diff → JSONL write on fd 3.
  const agentRuntime = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as AgentModeRuntime | undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: agentRuntime is a process-lifetime stable ref from globalThis; it never changes after App mounts
  useEffect(() => {
    if (!agentRuntime) return;
    // Toast-only stub in normal interactive mode provides emitEvent but not
    // capture/onCommand. Skip the post-process hook so renderer doesn't throw
    // each frame (the resulting unhandledRejection kills the TUI).
    if (typeof agentRuntime.capture !== "function") return;
    const captureFrame = () => {
      agentRuntime.capture();
    };
    renderer.addPostProcessFn(captureFrame);
    return () => {
      renderer.removePostProcessFn(captureFrame);
    };
  }, [renderer, agentRuntime]);
  // Wire fd4 input bridge: translate agent JSONL ops → synthetic key events.
  useAgentInputBridge(agentRuntime);
  return { renderer, agentRuntime };
}
