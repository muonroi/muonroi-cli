import { describe, expect, it, vi } from "vitest";
import type { PlanQuestion } from "../../../../types/index.js";
import { initialPlanQuestionsState, type PlanQuestionsState } from "../../../plan.js";
import { keyEvent, stateCell } from "../../__tests__/fakes.js";
import { PASS } from "../pass.js";
import { handlePlanQuestionsKey, type PlanQuestionsKeyCtx } from "../plan-questions.js";

const SELECT: PlanQuestion = {
  id: "db",
  question: "Which DB?",
  type: "select",
  options: [
    { id: "pg", label: "Postgres" },
    { id: "my", label: "MySQL" },
  ],
};
const TEXT: PlanQuestion = { id: "name", question: "Name?", type: "text" };

function setup(questions: PlanQuestion[], state: Partial<PlanQuestionsState> = {}) {
  const pqs = stateCell<PlanQuestionsState>({ ...initialPlanQuestionsState(), ...state });
  const isSinglePlan = questions.length === 1 && questions[0]?.type !== "multiselect";
  const ctx: PlanQuestionsKeyCtx = {
    dismissPlan: vi.fn(),
    handlePlanSelect: vi.fn(),
    isSinglePlan,
    planQuestions: questions,
    planTabCount: isSinglePlan ? 1 : questions.length + 1,
    pqsRef: pqs.ref,
    setPqs: pqs.set,
    showPlanPanel: questions.length > 0,
    submitPlanAnswers: vi.fn(),
  };
  return { pqs, ctx, press: (k: ReturnType<typeof keyEvent>) => handlePlanQuestionsKey(k, ctx, "plan-questions") };
}

describe("plan-questions keys", () => {
  it("passes keys on when the panel is hidden or another surface owns the keyboard", () => {
    const { ctx } = setup([]);
    expect(handlePlanQuestionsKey(keyEvent("down"), ctx, "plan-questions")).toBe(PASS);
    const open = setup([SELECT, TEXT]);
    expect(handlePlanQuestionsKey(keyEvent("down"), open.ctx, "askcard")).toBe(PASS);
  });

  it("Escape dismisses the plan", () => {
    const f = setup([SELECT, TEXT]);
    expect(f.press(keyEvent("escape"))).toBeUndefined();
    expect(f.ctx.dismissPlan).toHaveBeenCalledOnce();
  });

  it("Tab and Shift+Tab cycle over the question tabs plus the confirm tab", () => {
    const f = setup([SELECT, TEXT]);
    f.press(keyEvent("tab"));
    expect(f.pqs.value.tab).toBe(1);
    f.press(keyEvent("tab", { shift: true }));
    f.press(keyEvent("tab", { shift: true }));
    expect(f.pqs.value.tab).toBe(2);
  });

  it("up/down wrap over the options plus the custom row; a digit selects and answers", () => {
    const f = setup([SELECT, TEXT]);
    f.press(keyEvent("up"));
    expect(f.pqs.value.selected).toBe(2);
    f.press(keyEvent("down"));
    expect(f.pqs.value.selected).toBe(0);
    f.press(keyEvent("2"));
    expect(f.pqs.value.selected).toBe(1);
    expect(f.ctx.handlePlanSelect).toHaveBeenCalledWith(SELECT, 1, SELECT.options, true);
  });

  it("Enter on the confirm tab submits; a text question enters edit mode and typed text is answered", () => {
    const confirm = setup([SELECT, TEXT], { tab: 2 });
    confirm.press(keyEvent("return"));
    expect(confirm.ctx.submitPlanAnswers).toHaveBeenCalledOnce();

    const text = setup([SELECT, TEXT], { tab: 1 });
    text.press(keyEvent("x"));
    expect(text.pqs.value.editing).toBe(true);
    text.press(keyEvent("h"));
    text.press(keyEvent("i"));
    text.press(keyEvent("return"));
    expect(text.pqs.value).toMatchObject({ editing: false, tab: 2, answers: { name: "hi" } });
  });

  it("a single text question submits straight after its answer", () => {
    const f = setup([TEXT], { editing: true, customInputs: { name: "solo" } });
    f.press(keyEvent("return"));
    expect(f.pqs.value.answers).toEqual({ name: "solo" });
    expect(f.ctx.submitPlanAnswers).toHaveBeenCalledOnce();
  });
});
