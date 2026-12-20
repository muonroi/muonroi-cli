/**
 * hooks/use-ideal-recovery.ts — one job: own the /ideal recovery surfaces: the product-status card, the
 * halt recovery card (opened only through openHaltCard, which derives the recommended row), the init-new
 * and point-to-existing forms, and the continue-as-council progress card, plus the two --inject-halt*
 * test seams. Two contiguous runs of useAppLogic's hooks (the inter-card heartbeat sits between them),
 * each called at its original spot; params keep their original names so every deps array reads as before.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { logUIInteraction } from "../../../storage/index.js";
import type { PointToExistingFormState } from "../../components/point-to-existing-form-card.js";
import type { HaltChunk, ProductStatusCardData } from "../../../product-loop/types.js";
import { deriveHaltRecommendation } from "../../../product-loop/halt-recommendation.js";
import { SPRINT_FAILED_RECOVERY_OPTIONS } from "../../sprint-failed-halt.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { InitNewFormState } from "../../components/init-new-form-card.js";
import { useLiveState, type LiveUpdate } from "../../live-state.js";

export function useIdealRecoveryState() {
  const [productStatus, setProductStatus] = useState<ProductStatusCardData | null>(null);
  const [activeHaltCard, setActiveHaltCard] = useState<HaltChunk | null>(null);
  // Live: Enter on the halt card must run the option the cursor is on (the list
  // includes destructive Abort) even when ↑/↓ and Enter share a stdin chunk.
  const [haltSelectedIndex, setHaltSelectedIndex, haltSelectedIndexRef] = useLiveState(0);
  // A — most recent sprint number seen on a product_status_card, used to title
  // the recovery card ("Sprint N failed") when an /ideal run throws mid-run.
  const lastProductSprintNRef = useRef<number | null>(null);
  // Live: handleKey reads initNewFormRef so a ↑/↓+Enter burst scaffolds the stack/
  // template the cursor is on, not the one from the last render (live-state.ts).
  const [initNewForm, setInitNewForm, initNewFormRef] = useLiveState<InitNewFormState | null>(null);
  const lastInitNewStepRef = useRef<string | null>(null);
  return {
    productStatus,
    setProductStatus,
    activeHaltCard,
    setActiveHaltCard,
    haltSelectedIndex,
    setHaltSelectedIndex,
    haltSelectedIndexRef,
    lastProductSprintNRef,
    initNewForm,
    setInitNewForm,
    initNewFormRef,
    lastInitNewStepRef,
  };
}

export interface IdealRecoveryCardsParams {
  agent: Agent;
  initNewForm: InitNewFormState | null;
  lastInitNewStepRef: RefObject<string | null>;
  setActiveHaltCard: Dispatch<SetStateAction<HaltChunk | null>>;
  setHaltSelectedIndex: (update: LiveUpdate<number>) => void;
  startupConfig: any;
}

export function useIdealRecoveryCards(params: IdealRecoveryCardsParams) {
  const { agent, initNewForm, lastInitNewStepRef, setActiveHaltCard, setHaltSelectedIndex, startupConfig } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    const cur = initNewForm?.step ?? null;
    const prev = lastInitNewStepRef.current;
    if (cur !== prev) {
      if (cur !== null) {
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "init_new_step",
          data: { from: prev ?? "(closed)", to: cur },
        });
      }
      lastInitNewStepRef.current = cur;
    }
  }, [initNewForm?.step, agent]);
  const [pointToExistingForm, setPointToExistingForm] = useState<PointToExistingFormState | null>(null);
  const [councilProgress, setCouncilProgress] = useState<{
    status: "running" | "done" | "error";
    specPath: string;
    hasContent: boolean;
    error?: string;
  } | null>(null);
  /**
   * The ONE path that opens the halt recovery card. Both pieces of state move
   * together here so no site can open the card with a pre-selection of its own:
   * `deriveHaltRecommendation` decides the index, and `HaltRecoveryCard` renders
   * the reason from the SAME call on the same chunk, which is what keeps the
   * marked option and the reason shown for it from drifting apart (they did on
   * the post-debate card — 109aeef7). Every site used to call
   * `setHaltSelectedIndex(0)`, and on the CB-3 card index 0 is "Init new
   * project" — a scaffold, pre-selected on a tree that already exists.
   */

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const openHaltCard = useCallback(
    (halt: HaltChunk) => {
      setActiveHaltCard(halt);
      setHaltSelectedIndex(deriveHaltRecommendation(halt).index);
    },
    [setHaltSelectedIndex],
  );
  // TEST SEAM — inject a synthetic halt chunk on boot when --inject-halt is set.
  // This lets harness E2E specs verify the recovery card without a real CB-3 run.
  useEffect(() => {
    if (!startupConfig.injectHalt) return;
    openHaltCard({
      type: "halt",
      reason: "no_recipe",
      detail: "Injected by --inject-halt for E2E testing.",
      recovery_options: [
        {
          id: "init_new",
          label: "Init new project",
          description: "Run /ideal init to scaffold a fresh verify recipe.",
        },
        {
          id: "point_to_existing",
          label: "Point to existing recipe",
          description: "Provide the path to an existing verify-manifest.yml.",
        },
        {
          id: "continue_as_council",
          label: "Continue as council brainstorm",
          description: "Skip verification and proceed with the council debate flow.",
        },
      ],
    });
  }, [startupConfig.injectHalt, openHaltCard]);
  // TEST SEAM (A) — inject a synthetic sprint-failed recovery card on boot when
  // --inject-halt-sprint is set, so E2E specs can verify the break-recovery card.
  useEffect(() => {
    if (!startupConfig.injectHaltSprint) return;
    openHaltCard({
      type: "halt",
      reason: "sprint_failed",
      sprintN: 3,
      detail: "Injected by --inject-halt-sprint for E2E testing.",
      recovery_options: [...SPRINT_FAILED_RECOVERY_OPTIONS],
    });
  }, [startupConfig.injectHaltSprint, openHaltCard]);
  return { pointToExistingForm, setPointToExistingForm, councilProgress, setCouncilProgress, openHaltCard };
}
