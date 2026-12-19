/**
 * keys/plan-questions.ts — one job: handle keys while the plan-questions panel owns the keyboard
 * (tab between questions, pick or type answers, confirm/submit or dismiss the plan).
 */
import type { PlanQuestion } from "../../../types/index";
import type { LiveRef, LiveUpdate } from "../../live-state.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import type { PlanQuestionsState } from "../../plan";
import { isEscapeKey } from "../../utils/modal.js";
import { PASS } from "./pass.js";
import type { KeyEvent } from "@opentui/core";

export interface PlanQuestionsKeyCtx {
  dismissPlan: () => void;
  handlePlanSelect: (
    q: PlanQuestion,
    idx: number,
    options: { id: string; label: string }[],
    showCustom: boolean,
  ) => void;
  isSinglePlan: boolean;
  planQuestions: PlanQuestion[];
  planTabCount: number;
  pqsRef: LiveRef<PlanQuestionsState>;
  setPqs: (update: LiveUpdate<PlanQuestionsState>) => void;
  showPlanPanel: boolean;
  submitPlanAnswers: () => void;
}

export function handlePlanQuestionsKey(
  key: KeyEvent,
  ctx: PlanQuestionsKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const {
    dismissPlan,
    handlePlanSelect,
    isSinglePlan,
    planQuestions,
    planTabCount,
    pqsRef,
    setPqs,
    showPlanPanel,
    submitPlanAnswers,
  } = ctx;
  if (showPlanPanel && modalOwnsKeyboard(modalOwnerNow, "plan-questions")) {
    // Live reads (see pqsRef): a Tab/Down in the same stdin chunk has already
    // moved the ref even though this closure still holds the last render.
    const pqsNow = pqsRef.current;
    const isPlanConfirmTabNow = !isSinglePlan && pqsNow.tab === planQuestions.length;
    const q = planQuestions[pqsNow.tab];

    // Escape always dismisses
    if (isEscapeKey(key)) {
      dismissPlan();
      return;
    }

    // When editing custom text input
    if (pqsNow.editing && !isPlanConfirmTabNow) {
      if (key.name === "return") {
        const qId = q?.id;
        if (qId) {
          const text = (pqsNow.customInputs[qId] ?? "").trim();
          if (text) {
            if (q.type === "multiselect") {
              const existing = (pqsNow.answers[qId] as string[] | undefined) ?? [];
              const next = existing.includes(text) ? existing : [...existing, text];
              setPqs((s) => ({ ...s, editing: false, answers: { ...s.answers, [qId]: next } }));
            } else if (q.type === "text") {
              setPqs((s) => ({ ...s, editing: false, answers: { ...s.answers, [qId]: text } }));
              if (isSinglePlan) {
                submitPlanAnswers();
                return;
              }
              setPqs((s) => ({ ...s, tab: s.tab + 1, selected: 0 }));
            } else {
              setPqs((s) => ({ ...s, editing: false, answers: { ...s.answers, [qId]: text } }));
              if (isSinglePlan) {
                submitPlanAnswers();
                return;
              }
              setPqs((s) => ({ ...s, tab: s.tab + 1, selected: 0 }));
            }
          } else {
            setPqs((s) => ({ ...s, editing: false }));
          }
        }
        return;
      }
      if (key.name === "backspace") {
        const qId = q?.id;
        if (qId)
          setPqs((s) => ({
            ...s,
            customInputs: { ...s.customInputs, [qId]: (s.customInputs[qId] ?? "").slice(0, -1) },
          }));
        return;
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        const qId = q?.id;
        if (qId)
          setPqs((s) => ({
            ...s,
            customInputs: { ...s.customInputs, [qId]: (s.customInputs[qId] ?? "") + key.sequence },
          }));
        return;
      }
      return;
    }

    // Tab / left / right — switch between question tabs
    if (key.name === "tab") {
      const dir = key.shift ? -1 : 1;
      setPqs((s) => ({ ...s, tab: (s.tab + dir + planTabCount) % planTabCount, selected: 0 }));
      return;
    }
    if (key.name === "left" || key.name === "h") {
      setPqs((s) => ({ ...s, tab: (s.tab - 1 + planTabCount) % planTabCount, selected: 0 }));
      return;
    }
    if (key.name === "right" || key.name === "l") {
      setPqs((s) => ({ ...s, tab: (s.tab + 1) % planTabCount, selected: 0 }));
      return;
    }

    // Confirm tab
    if (isPlanConfirmTabNow) {
      if (key.name === "return") {
        submitPlanAnswers();
        return;
      }
      return;
    }

    if (!q) return;

    // Text-only question (no options)
    if (q.type === "text") {
      setPqs((s) => ({ ...s, editing: true }));
      return;
    }

    // Up/down — navigate options
    const options = q.options ?? [];
    const showCustom = true;
    const totalItems = options.length + 1;

    if (key.name === "up" || key.name === "k") {
      setPqs((s) => ({ ...s, selected: (s.selected - 1 + totalItems) % totalItems }));
      return;
    }
    if (key.name === "down" || key.name === "j") {
      setPqs((s) => ({ ...s, selected: (s.selected + 1) % totalItems }));
      return;
    }

    // Number keys 1-9 for quick selection
    const digit = Number(key.name);
    if (!Number.isNaN(digit) && digit >= 1 && digit <= Math.min(totalItems, 9)) {
      const idx = digit - 1;
      setPqs((s) => ({ ...s, selected: idx }));
      handlePlanSelect(q, idx, options, showCustom);
      return;
    }

    // Enter — select current option
    if (key.name === "return") {
      handlePlanSelect(q, pqsNow.selected, options, showCustom);
      return;
    }

    return;
  }
  return PASS;
}
