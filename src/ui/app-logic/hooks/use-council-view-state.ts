/**
 * hooks/use-council-view-state.ts — one job: own the council view state. useCouncilViewState holds the
 * question/preflight cards (with their synchronous ref mirrors), the inter-card heartbeat ref, statuses,
 * phases, debate messages, transcript/todo/stance-matrix toggles, steer mode and per-turn expansion;
 * useCouncilRoundsState holds the info cards, rail metadata, convene banner, round records, selected round
 * and placeholders, plus applyCouncilMetaPatch / applyCouncilRound. Two hooks because useAppLogic's /compact
 * progress state sits between the two runs in hook order; each is a contiguous run called at its original
 * spot, and names are unchanged so every deps array reads as before.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CouncilCardState } from "../../components/council-question-card.js";
import { isCouncilStartPatch } from "../../utils/format.js";
import type {
  CouncilInfoCard,
  CouncilMessage,
  CouncilMetaPatch,
  CouncilPhaseEvent,
  CouncilQuestionData,
  CouncilRoundRecord,
  CouncilStatusData,
} from "../../../types/index";

export function useCouncilViewState() {
  const [pendingCouncilQuestion, setPendingCouncilQuestion] = useState<CouncilQuestionData | null>(null);
  const [councilCardState, setCouncilCardState] = useState<CouncilCardState | null>(null);
  const [preflightCardState, setPreflightCardState] = useState<CouncilCardState | null>(null);
  // Ref mirrors — keep current synchronously so keyboard-burst handlers read
  // the correct idx without waiting on React's setState commit (same pattern as showSlashMenuRef).
  const pendingCouncilQuestionRef = useRef<CouncilQuestionData | null>(null);
  const councilCardStateRef = useRef<CouncilCardState | null>(null);
  const preflightCardStateRef = useRef<CouncilCardState | null>(null);
  // E2 — post-action heartbeat shown while waiting for the NEXT chunk after the
  // user answers an AskCard. Avoids the silent gap between accept-N and the
  // arrival of chunk-(N+1) (next AskCard, council phase chunk, sprint stage).
  // The chunk loop in /ideal calls clearInterCardHeartbeat() on every chunk.
  const interCardHeartbeatRef = useRef<{ interval: ReturnType<typeof setInterval>; marker: string } | null>(null);
  const setPendingCouncilQuestionSync = useCallback((v: CouncilQuestionData | null) => {
    pendingCouncilQuestionRef.current = v;
    setPendingCouncilQuestion(v);
  }, []);
  const setCouncilCardStateSync = useCallback(
    (v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null)) => {
      // Compute the new value against the CURRENT ref so the ref reflects the
      // latest state immediately — handlers running before React flushes the
      // setState updater must see this value. Putting the ref write inside
      // the updater closure defers it until React commits, which races with
      // a harness Enter that arrives between this call and the React flush.
      const next =
        typeof v === "function"
          ? (v as (p: CouncilCardState | null) => CouncilCardState | null)(councilCardStateRef.current)
          : v;
      councilCardStateRef.current = next;
      setCouncilCardState(next);
    },
    [],
  );
  const setPreflightCardStateSync = useCallback(
    (v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null)) => {
      // Same pattern as setCouncilCardStateSync — ref must be written before
      // the React batch flush so synchronous handlers see the latest value.
      const next =
        typeof v === "function"
          ? (v as (p: CouncilCardState | null) => CouncilCardState | null)(preflightCardStateRef.current)
          : v;
      preflightCardStateRef.current = next;
      setPreflightCardState(next);
    },
    [],
  );
  const [pendingCouncilPreflight, setPendingCouncilPreflight] = useState<{
    preflightId: string;
    problemStatement: string;
    constraints: string[];
    successCriteria: string[];
    scope: string;
    participants: Array<{ role: string; model: string }>;
    researchNeeded: boolean;
  } | null>(null);
  const [councilStatuses, setCouncilStatuses] = useState<CouncilStatusData[]>([]);
  const councilDoneAtRef = useRef<Map<string, number>>(new Map());
  const [councilPhases, setCouncilPhases] = useState<CouncilPhaseEvent[]>([]);
  const [councilMessages, setCouncilMessages] = useState<CouncilMessage[]>([]);
  // Debate transcript pill: collapsed by default (shows a live tail while the
  // debate runs, a one-line summary once done). Ctrl+O expands to the full
  // back-and-forth. Synthesis renders outside the pill so it stays visible.
  const [councilTranscriptExpanded, setCouncilTranscriptExpanded] = useState(false);
  // Peek toggle (ctrl+e) for the todo panel while it auto-collapses during a
  // council debate. Default collapsed; expands back to the full panel on demand.
  const [councilTodoExpanded, setCouncilTodoExpanded] = useState(false);
  // Ctrl+T — the stance matrix (design S4) overlaid on the transcript. Lives
  // here rather than in app.tsx because handleKey owns every council binding.
  const [stanceMatrixOpen, setStanceMatrixOpen] = useState(false);
  // Ref mirror so the Ctrl+←/→ branch can tell whether the matrix owns that key
  // without adding stanceMatrixOpen to handleKey's dep list.
  const stanceMatrixOpenRef = useRef(false);
  // S5 — steer mode. Ctrl+S arms it while a debate is live; the next submitted
  // message goes to the council's steering inbox rather than the message queue.
  // A MODE rather than a modal on purpose: the submit path already handles
  // Return correctly, and a new card would have to fight the ~20 other Return
  // handlers in the key router (app-logic/keys/route.ts) for the key.
  const [councilSteerMode, setCouncilSteerMode] = useState(false);
  const councilSteerModeRef = useRef(false);
  useEffect(() => {
    councilSteerModeRef.current = councilSteerMode;
  }, [councilSteerMode]);
  // S4 — the cell under the cursor, as absolute (criterion row, roster column)
  // indices. Ctrl+↑↓←→ moves it and the quote panel follows; the matrix scrolls
  // its own column window to keep the selection visible.
  const [stanceCell, setStanceCell] = useState<{ row: number; col: number }>({ row: 0, col: 0 });
  useEffect(() => {
    stanceMatrixOpenRef.current = stanceMatrixOpen;
    // Reopening always starts at the first cell — a stale cursor from a prior
    // debate would open the matrix scrolled past the panelists that matter.
    if (!stanceMatrixOpen) setStanceCell({ row: 0, col: 0 });
  }, [stanceMatrixOpen]);
  // Per-turn expand state for council debate bubbles, keyed by the turn's index
  // in `councilMessages` (the same index the Semantic id `council-msg-N` uses).
  // Sits BESIDE councilTranscriptExpanded rather than replacing it: Ctrl+O still
  // expands everything at once, this is the per-turn override.
  const [expandedTurns, setExpandedTurns] = useState<ReadonlySet<number>>(() => new Set<number>());
  const toggleTurnExpanded = useCallback((idx: number) => {
    setExpandedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);
  // Ref mirror so the Ctrl+↵ binding can find the newest turn without putting
  // councilMessages on handleKey's dep list (same pattern as councilStatusesRef).
  const councilMessagesRef = useRef<CouncilMessage[]>([]);
  useEffect(() => {
    councilMessagesRef.current = councilMessages;
  }, [councilMessages]);
  return {
    councilStatuses,
    interCardHeartbeatRef,
    setCouncilStatuses,
    councilDoneAtRef,
    setCouncilMessages,
    setCouncilPhases,
    setCouncilCardStateSync,
    setPendingCouncilQuestionSync,
    councilSteerModeRef,
    pendingCouncilQuestionRef,
    preflightCardStateRef,
    setCouncilSteerMode,
    setPendingCouncilPreflight,
    setPreflightCardStateSync,
    pendingCouncilQuestion,
    pendingCouncilPreflight,
    councilCardStateRef,
    councilMessagesRef,
    setCouncilTodoExpanded,
    setCouncilTranscriptExpanded,
    setStanceCell,
    setStanceMatrixOpen,
    stanceMatrixOpenRef,
    toggleTurnExpanded,
    councilCardState,
    councilMessages,
    councilTranscriptExpanded,
    councilTodoExpanded,
    councilSteerMode,
    stanceMatrixOpen,
    stanceCell,
    expandedTurns,
    councilPhases,
    preflightCardState,
  };
}

export interface CouncilRoundsStateParams {
  councilStatuses: CouncilStatusData[];
}

export function useCouncilRoundsState(params: CouncilRoundsStateParams) {
  const { councilStatuses } = params;
  const [councilInfoCards, setCouncilInfoCards] = useState<CouncilInfoCard[]>([]);
  // P3 — council metadata for the context rail (leader/panel/budget/research/
  // cost), upsert-merged from incremental council_meta patches.
  const [councilMeta, setCouncilMeta] = useState<CouncilMetaPatch>({});
  // Stance-matrix dimensions, mirrored so the Ctrl+arrow branch can clamp the
  // cursor without pulling councilMeta into handleKey's dep list. Clamping HERE
  // rather than at render is what keeps the cursor reversible: an unclamped
  // increment would need as many presses back as it took to overshoot.
  const stanceDimsRef = useRef<{ rows: number; cols: number }>({ rows: 0, cols: 0 });
  useEffect(() => {
    const ledger = councilMeta.panelLedger ?? [];
    stanceDimsRef.current = {
      rows: councilMeta.stanceRows?.length || councilMeta.successCriteria?.length || 0,
      cols: ledger.length > 0 ? ledger.filter((e) => e.role !== "leader").length : (councilMeta.panel?.length ?? 0),
    };
  }, [councilMeta]);
  // The convene reason ("heavy · analyze") parsed out of the stripped
  // `[Auto-council triggered: …]` line, promoted to the sticky banner header
  // instead of being scrolled past in the transcript. Null for user-initiated
  // /council. The preamble-window ref scopes `↳ …` echo stripping to the
  // convene→first-debate-turn span (see council-preamble.ts).
  const [councilConvene, setCouncilConvene] = useState<string | null>(null);
  const inCouncilPreambleRef = useRef(false);
  // Tracks the current council's topic so a NEW council (topic change) can flush
  // the prior council's residue even when clearLiveTurnUi (turn-end) was skipped
  // — e.g. an Esc-interrupt before a fresh /council. applyCouncilMetaPatch is
  // defined below, after councilRounds, so it can reset that state too.
  const councilTopicRef = useRef<string | undefined>(undefined);
  // P5/P6 — per-round lifecycle records, upsert-merged by round number so a
  // `running` record is overwritten by its `done` record in place.
  const [councilRounds, setCouncilRounds] = useState<CouncilRoundRecord[]>([]);
  // P2/D — round selected in the rail to scope the MAIN transcript pane. null =
  // global (all/live rounds). Mirrored into a ref so the global key handler can
  // read the current round list without re-subscribing on every round update.
  const [selectedRound, setSelectedRound] = useState<number | null>(null);
  // Mirrors councilStatuses for the global key handler: ctrl+e only belongs to
  // the council todo panel while that panel is actually auto-collapsed, which
  // app.tsx gates on `councilStatuses.length > 0`. Reading it from a ref keeps
  // handleKey off the councilStatuses dep list.
  const councilStatusesRef = useRef<CouncilStatusData[]>([]);
  useEffect(() => {
    councilStatusesRef.current = councilStatuses;
  }, [councilStatuses]);
  const councilRoundsRef = useRef<CouncilRoundRecord[]>([]);
  useEffect(() => {
    councilRoundsRef.current = councilRounds;
    // Drop a stale selection if that round is gone (new debate / cleared).
    if (selectedRound !== null && !councilRounds.some((r) => r.round === selectedRound)) {
      setSelectedRound(null);
    }
  }, [councilRounds, selectedRound]);
  const applyCouncilMetaPatch = useCallback((patch: CouncilMetaPatch) => {
    const newTopic = patch.topic;
    // The council entrypoint (index.ts) emits leader+panel+topic together exactly
    // once, at the START of each debate; every later patch is partial (a lone
    // roundBudget / researchMode / successCriteria / criteriaMet). That combo is
    // the STRONGEST new-council signal — stronger than a topic change, which
    // misses a re-run on the SAME topic (auto-council re-firing on a phase, or a
    // fresh /council after an Esc that skipped clearLiveTurnUi) and leaks the
    // prior council's pinned successCriteria into the rail as stale ○ rows (F5).
    // Reset on it unconditionally; keep the topic-change check as a fallback.
    const isCouncilStart = isCouncilStartPatch(patch);
    const isNewTopic = !!newTopic && !!councilTopicRef.current && newTopic !== councilTopicRef.current;
    if (newTopic) councilTopicRef.current = newTopic;
    if (isCouncilStart || isNewTopic) {
      // Flush prior round records + replace meta so a previous council's Progress
      // row / criteriaMet / successCriteria / leader / panel can't bleed into the
      // new one. selectedRound follows via the councilRounds effect above.
      setCouncilRounds([]);
      setCouncilMeta({ ...patch });
      // Open the preamble-strip window at council start so the bare `↳ <answer>`
      // clarification echoes are stripped even on the user-initiated /council path
      // (which emits no `[Auto-council triggered]` trigger line). Closed on the
      // first council_round. Distinctive noise lines strip regardless of window.
      inCouncilPreambleRef.current = true;
      return;
    }
    setCouncilMeta((prev) => ({ ...prev, ...patch }));
  }, []);
  const applyCouncilRound = useCallback((rec: CouncilRoundRecord) => {
    // First real debate round → close the preamble-strip window so later
    // unrelated `↳ …` lines (e.g. EE rating reminders) survive. Shared by every
    // council loop, so the close happens once here rather than at each call site.
    inCouncilPreambleRef.current = false;
    setCouncilRounds((prev) => {
      const idx = prev.findIndex((r) => r.round === rec.round);
      if (idx < 0) return [...prev, rec];
      const next = prev.slice();
      // Preserve fields from the running record the done record may omit.
      next[idx] = { ...next[idx], ...rec };
      return next;
    });
  }, []);
  const [councilPlaceholders, setCouncilPlaceholders] = useState<
    Map<
      string,
      { role: string; side: "left" | "right"; color: string; variant: "participant" | "leader"; detail?: string }
    >
  >(new Map());
  return {
    setCouncilInfoCards,
    setCouncilMeta,
    setCouncilConvene,
    inCouncilPreambleRef,
    setCouncilRounds,
    setSelectedRound,
    setCouncilPlaceholders,
    councilTopicRef,
    applyCouncilMetaPatch,
    applyCouncilRound,
    councilRoundsRef,
    councilStatusesRef,
    stanceDimsRef,
    councilInfoCards,
    councilMeta,
    councilConvene,
    councilRounds,
    selectedRound,
    councilPlaceholders,
  };
}
