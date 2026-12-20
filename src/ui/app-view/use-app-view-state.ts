/**
 * app-view/use-app-view-state.ts — one job: own App's own view state: whether a tool group is streaming,
 * the (second) agent-mode input bridge, the opt-in scroll-geometry sampler, rail visibility/width and the
 * run-config / activity / watchlist selections, and the sprint stage with its status-bar segment, 1 s
 * clock and rolling activity tail.
 * A contiguous run of App's hooks, called at the same spot; params keep their original names so every
 * deps array reads as before. State stays here (App level): the components under app-view/ are stateless.
 */
import { useEffect, useMemo, useState, type RefObject } from "react";
import { internalActivityForDisplay } from "../utils/internal-activity.js";
import { useAgentInputBridge, type AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import { isContextRailEnabled } from "../../workflow/flags.js";
import { deriveSprintStage, pushActivity } from "../components/sprint-stage.js";
import { statusBarStore } from "../../state/status-bar-store.js";
import type { ChatEntry, CouncilPhaseEvent, SubagentStatus } from "../../types/index.js";
import type { ScrollBoxRenderable } from "@opentui/core";

export interface AppViewStateParams {
  activeSubagent: SubagentStatus | null;
  agentRuntime: AgentModeRuntime | undefined;
  councilPhases: CouncilPhaseEvent[];
  messages: ChatEntry[];
  railVisible: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  width: number;
}

export function useAppViewState(params: AppViewStateParams) {
  const { activeSubagent, agentRuntime, councilPhases, messages, railVisible, scrollRef, width } = params;
  // True while a tool group is streaming its items. Gates the legacy inline
  // activeToolCalls list so a running tool isn't printed twice (see below).
  const hasActiveToolGroup = useMemo(
    () => messages.some((entry) => internalActivityForDisplay(entry)?.toolGroup?.state === "active"),
    [messages],
  );

  // Agent-mode input bridge: translate harness {op:"type"/"press"} commands into
  // synthetic OpenTUI keypresses (via the shared useAppContext().keyHandler) so
  // an external driver (MCP harness / vitest spec) can actually type into the
  // composer. It was imported but never mounted — the agent-mode command channel
  // had no consumer, so type/press silently no-opped (frames flowed out, input
  // was dead). No-op when agentRuntime is undefined (normal interactive mode).
  useAgentInputBridge(agentRuntime);

  // Publish the transcript scrollbox's geometry so a spec can tell WHY a scroll
  // assertion failed. Without it, "the lock did not engage" and "the transcript
  // never overflowed, so there was nothing to scroll away from" are the same
  // observation — which is what made scroll-lock.spec unfixable by inspection
  // (measured: scrollHeight 27 == viewportH 27 at the instant `idle` fired).
  //
  // Opt-in (MUONROI_HARNESS_SCROLL_GEOM=1) on top of agent-mode, so a spec that
  // does not ask for it is bit-for-bit unaffected: this adds a timer and extra
  // frames, and the harness shares a process boundary with a native renderer
  // that segfaults under load. Observability must not perturb the thing it
  // observes.
  //
  // Sampled on an interval, never read during render: scrollHeight/viewport are
  // layout getters, and sampling them outside the render pass keeps them from
  // feeding back into it. setState only on a real change, so a settled
  // transcript stops producing frames.
  const [scrollGeom, setScrollGeom] = useState<{
    vpH: number;
    scrollH: number;
    top: number;
    manual: boolean;
  } | null>(null);
  useEffect(() => {
    if (!agentRuntime || process.env.MUONROI_HARNESS_SCROLL_GEOM !== "1") return;
    const read = () => {
      const sb = scrollRef.current;
      if (!sb) return;
      const next = {
        vpH: (sb.viewport as unknown as { height?: number })?.height ?? -1,
        scrollH: sb.scrollHeight ?? -1,
        // Sampled with vpH/scrollH so "pinned" is decided on one instant, not on a
        // render-time scrollTop paired with a geometry from up to 200 ms earlier.
        top: sb.scrollTop ?? -1,
        manual: Boolean((sb as unknown as { _hasManualScroll?: boolean })._hasManualScroll),
      };
      setScrollGeom((prev) =>
        prev &&
        prev.vpH === next.vpH &&
        prev.scrollH === next.scrollH &&
        prev.top === next.top &&
        prev.manual === next.manual
          ? prev
          : next,
      );
    };
    const id = setInterval(read, 200);
    return () => clearInterval(id);
  }, [agentRuntime, scrollRef]);

  // Context rail (MUONROI_CONTEXT_RAIL): only render when enabled, the user
  // hasn't hidden it (Ctrl+B), and the terminal is wide enough that a fixed
  // side panel doesn't starve the transcript. Below 100 cols it stays inline.
  const railActive = isContextRailEnabled() && railVisible && width >= 100;
  // Design 2A — the nine static config rows collapse into one `▸ Run config`
  // row at the bottom of the rail. Collapsed by default (that is the whole
  // point: they never change after the run starts); click the row to unfold.
  const [runConfigExpanded, setRunConfigExpanded] = useState(false);
  const [selectedActivityId, setSelectedActivityId] = useState<string | null>(null);
  // 2C — bumped to re-baseline the "While you were away" band, which is how it
  // clears without also un-locking the transcript.
  const [watchlistCleared, setWatchlistCleared] = useState(0);
  const railWidth = Math.min(40, Math.max(28, Math.floor(width * 0.28)));

  // ── Stage awareness (/ideal sprint loop) ──────────────────────────────────
  // The rail keeps a small fixed IDENTITY block plus ONE stage block that swaps
  // with the current sprint stage; the main panel gets a live status strip so
  // it never goes silent during plan/research/implement.
  const sprintStage = useMemo(() => deriveSprintStage(councilPhases), [councilPhases]);
  // Sprint progress segment from the status-bar store (already tracked for the
  // bottom bar) — subscribed here so the rail/strip can show "n/m · x/y".
  const [sprintSeg, setSprintSeg] = useState(() => statusBarStore.getState().sprint);
  useEffect(() => statusBarStore.subscribe((s) => setSprintSeg((prev) => (prev === s.sprint ? prev : s.sprint))), []);
  // 1s ticking clock while a sprint stage is active, so elapsed displays tick
  // continuously instead of freezing between chunks.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!sprintStage) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sprintStage]);
  // Rolling ring of the latest sub-agent activity details (implement stage) —
  // fed by the same SubagentStatus events SubagentActivity renders, reset when
  // the stage changes so sprint 2 doesn't inherit sprint 1's tail.
  const [stageActivity, setStageActivity] = useState<readonly string[]>([]);
  const stagePhaseId = sprintStage?.phaseId ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: stagePhaseId is the TRIGGER, not a value the body reads — the point is to clear the activity list on every phase change. Taking the rule's advice would run this once and never reset again.
  useEffect(() => {
    setStageActivity([]);
  }, [stagePhaseId]);
  const subagentDetail = activeSubagent?.detail ?? null;
  useEffect(() => {
    if (!stagePhaseId || !subagentDetail) return;
    setStageActivity((prev) => pushActivity(prev, subagentDetail));
  }, [stagePhaseId, subagentDetail]);
  return {
    hasActiveToolGroup,
    scrollGeom,
    railActive,
    runConfigExpanded,
    setRunConfigExpanded,
    selectedActivityId,
    setSelectedActivityId,
    watchlistCleared,
    setWatchlistCleared,
    railWidth,
    sprintStage,
    sprintSeg,
    nowTick,
    stageActivity,
  };
}
