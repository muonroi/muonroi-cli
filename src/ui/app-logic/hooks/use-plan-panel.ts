/**
 * hooks/use-plan-panel.ts — one job: drive the plan-questions panel (its derived tabs, dismiss, select,
 * submit the answers as the next turn) and dismiss the /btw overlay.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { formatPlanAnswers, initialPlanQuestionsState, type PlanQuestionsState } from "../../plan";
import type { Plan, PlanQuestion } from "../../../types/index";
import type { BtwState } from "../../components/btw-overlay.js";
import type { LiveRef, LiveUpdate } from "../../live-state.js";

export interface PlanPanelParams {
  activePlan: Plan | null;
  btwAbortRef: RefObject<AbortController | null>;
  btwStateRef: RefObject<BtwState | null>;
  pqs: PlanQuestionsState;
  pqsRef: LiveRef<PlanQuestionsState>;
  processMessage: (
    text: string,
    displayText?: string | undefined,
    images?: { path: string; mediaType: string; base64: string }[] | undefined,
    internalActivity?: boolean | "autopilot",
  ) => Promise<void>;
  setActivePlan: Dispatch<SetStateAction<Plan | null>>;
  setBtwState: Dispatch<SetStateAction<BtwState | null>>;
  setPqs: (update: LiveUpdate<PlanQuestionsState>) => void;
}

export function usePlanPanel(params: PlanPanelParams) {
  const { activePlan, btwAbortRef, btwStateRef, pqs, pqsRef, processMessage, setActivePlan, setBtwState, setPqs } =
    params;
  const showPlanPanel = !!activePlan?.questions?.length;
  const planQuestions = activePlan?.questions ?? [];
  const isSinglePlan = planQuestions.length === 1 && planQuestions[0]?.type !== "multiselect";
  const planTabCount = isSinglePlan ? 1 : planQuestions.length + 1;
  const isPlanConfirmTab = !isSinglePlan && pqs.tab === planQuestions.length;

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const dismissPlan = useCallback(() => {
    setActivePlan(null);
    setPqs(initialPlanQuestionsState());
  }, [setPqs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const submitPlanAnswers = useCallback(() => {
    if (!activePlan?.questions?.length) return;
    const text = formatPlanAnswers(activePlan.questions, pqsRef.current.answers);
    setActivePlan(null);
    setPqs(initialPlanQuestionsState());
    processMessage(text);
  }, [activePlan, processMessage, pqsRef, setPqs]);

  const handlePlanSelect = useCallback(
    (q: PlanQuestion, idx: number, options: { id: string; label: string }[], showCustom: boolean) => {
      const isCustom = showCustom && idx === options.length;
      if (isCustom) {
        if (q.type === "multiselect") {
          const customVal = pqsRef.current.customInputs[q.id] ?? "";
          if (customVal) {
            const existing = (pqsRef.current.answers[q.id] as string[] | undefined) ?? [];
            if (existing.includes(customVal)) {
              setPqs((s) => ({ ...s, answers: { ...s.answers, [q.id]: existing.filter((x) => x !== customVal) } }));
            } else {
              setPqs((s) => ({ ...s, editing: true }));
            }
          } else {
            setPqs((s) => ({ ...s, editing: true }));
          }
        } else {
          setPqs((s) => ({ ...s, editing: true }));
        }
        return;
      }
      const opt = options[idx];
      if (!opt) return;

      if (q.type === "multiselect") {
        setPqs((s) => {
          const existing = (s.answers[q.id] as string[] | undefined) ?? [];
          const next = existing.includes(opt.id) ? existing.filter((x) => x !== opt.id) : [...existing, opt.id];
          return { ...s, answers: { ...s.answers, [q.id]: next } };
        });
      } else {
        setPqs((s) => ({ ...s, answers: { ...s.answers, [q.id]: opt.id } }));
        if (isSinglePlan) {
          submitPlanAnswers();
          return;
        }
        setPqs((s) => ({ ...s, tab: s.tab + 1, selected: 0 }));
      }
    },
    [pqsRef, setPqs, isSinglePlan, submitPlanAnswers],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const dismissBtw = useCallback(() => {
    btwAbortRef.current?.abort();
    btwAbortRef.current = null;
    btwStateRef.current = null;
    setBtwState(null);
  }, []);
  return {
    showPlanPanel,
    planQuestions,
    isSinglePlan,
    planTabCount,
    isPlanConfirmTab,
    dismissPlan,
    submitPlanAnswers,
    handlePlanSelect,
    dismissBtw,
  };
}
