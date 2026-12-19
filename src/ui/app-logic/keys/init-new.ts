/**
 * keys/init-new.ts — one job: handle keys while the /init new-project form owns the keyboard
 * (name entry, then the BB-template / FE-stack pickers, then scaffolding).
 */
import { BB_TEMPLATE_OPTIONS, FE_STACK_OPTIONS, type InitNewFormState } from "../../components/init-new-form-card.js";
import type { LiveUpdate } from "../../live-state.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import { isEscapeKey } from "../../utils/modal.js";
import { PASS } from "./pass.js";
import type { KeyEvent } from "@opentui/core";

export interface InitNewKeyCtx {
  runScaffoldAttempt: (replayInputs: NonNullable<InitNewFormState["replayInputs"]>) => Promise<void>;
  setInitNewForm: (update: LiveUpdate<InitNewFormState | null>) => void;
}

export function handleInitNewFormKey(
  key: KeyEvent,
  ctx: InitNewKeyCtx,
  initNewFormNow: InitNewFormState | null,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const { runScaffoldAttempt, setInitNewForm } = ctx;
  // Init-new form intercepts all input while open.
  if (initNewFormNow && modalOwnsKeyboard(modalOwnerNow, "init-new-form")) {
    if (initNewFormNow.step === "name") {
      if (isEscapeKey(key)) {
        setInitNewForm(null);
        return;
      }
      if (key.name === "return") {
        const name = initNewFormNow.nameInput.trim();
        if (!name) {
          setInitNewForm((s) => (s ? { ...s, nameError: "Project name cannot be empty." } : s));
          return;
        }
        if (name.includes("/") || name.includes("\\") || name.includes("..")) {
          setInitNewForm((s) => (s ? { ...s, nameError: "Name cannot contain path separators." } : s));
          return;
        }
        setInitNewForm((s) => (s ? { ...s, step: "fe-stack", nameError: null } : s));
        return;
      }
      if (key.name === "backspace" || key.name === "delete") {
        setInitNewForm((s) => (s ? { ...s, nameInput: s.nameInput.slice(0, -1), nameError: null } : s));
        return;
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        setInitNewForm((s) => (s ? { ...s, nameInput: s.nameInput + key.sequence, nameError: null } : s));
        return;
      }
      return;
    }
    if (initNewFormNow.step === "fe-stack") {
      if (isEscapeKey(key)) {
        setInitNewForm((s) => (s ? { ...s, step: "name" } : s));
        return;
      }
      if (key.name === "up") {
        setInitNewForm((s) => (s ? { ...s, feStackIndex: Math.max(0, s.feStackIndex - 1) } : s));
        return;
      }
      if (key.name === "down") {
        setInitNewForm((s) =>
          s ? { ...s, feStackIndex: Math.min(FE_STACK_OPTIONS.length - 1, s.feStackIndex + 1) } : s,
        );
        return;
      }
      if (key.name === "return") {
        // Plan 23-02 — when /ideal intent is captured, route through EE design.
        if (initNewFormNow.intent.trim().length > 0) {
          setInitNewForm((s) => (s ? { ...s, step: "designing", designError: null } : s));
          (async () => {
            try {
              const { designBBPackages } = await import("../../../ee/bb-design.js");
              const result = await designBBPackages(initNewFormNow.intent, {
                allowCommercial: initNewFormNow.allowCommercial,
              });
              setInitNewForm((s) => {
                if (!s) return s;
                if (result) {
                  return {
                    ...s,
                    step: "design-preview",
                    bbDesign: result,
                    packageToggles: result.packageIds.map(() => true),
                    designCursor: 0,
                  };
                }
                return { ...s, step: "bb-template", designError: "EE unavailable" };
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              setInitNewForm((s) => (s ? { ...s, step: "bb-template", designError: msg } : s));
            }
          })();
          return;
        }
        // No intent → manual template picker (task 6.2a, back-compat).
        setInitNewForm((s) => (s ? { ...s, step: "bb-template" } : s));
        return;
      }
      return;
    }
    // Plan 23-02 — EE designing step. Esc skips to manual menu; ignore other keys.
    if (initNewFormNow.step === "designing") {
      if (isEscapeKey(key)) {
        setInitNewForm((s) => (s ? { ...s, step: "bb-template" } : s));
        return;
      }
      return;
    }
    // Plan 23-02 — EE design-preview step: navigate / toggle / confirm.
    if (initNewFormNow.step === "design-preview") {
      if (isEscapeKey(key)) {
        setInitNewForm((s) => (s ? { ...s, step: "bb-template" } : s));
        return;
      }
      if (key.name === "up") {
        setInitNewForm((s) => (s ? { ...s, designCursor: Math.max(0, s.designCursor - 1) } : s));
        return;
      }
      if (key.name === "down") {
        setInitNewForm((s) =>
          s
            ? {
                ...s,
                designCursor: Math.min((s.bbDesign?.packageIds.length ?? 1) - 1, s.designCursor + 1),
              }
            : s,
        );
        return;
      }
      if (key.name === "space" || key.sequence === " ") {
        setInitNewForm((s) => {
          if (!s?.bbDesign) return s;
          const toggles = [...s.packageToggles];
          toggles[s.designCursor] = !(toggles[s.designCursor] ?? true);
          return { ...s, packageToggles: toggles };
        });
        return;
      }
      if (key.sequence === "c" || key.sequence === "C") {
        // Toggle commercial flag + re-run design.
        const nextAllowCommercial = !initNewFormNow.allowCommercial;
        setInitNewForm((s) =>
          s
            ? {
                ...s,
                step: "designing",
                allowCommercial: nextAllowCommercial,
                designError: null,
              }
            : s,
        );
        (async () => {
          try {
            const { designBBPackages } = await import("../../../ee/bb-design.js");
            const result = await designBBPackages(initNewFormNow.intent, {
              allowCommercial: nextAllowCommercial,
            });
            setInitNewForm((s) => {
              if (!s) return s;
              if (result) {
                return {
                  ...s,
                  step: "design-preview",
                  bbDesign: result,
                  packageToggles: result.packageIds.map(() => true),
                  designCursor: 0,
                };
              }
              return { ...s, step: "bb-template", designError: "EE unavailable" };
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            setInitNewForm((s) => (s ? { ...s, step: "bb-template", designError: msg } : s));
          }
        })();
        return;
      }
      if (key.name === "return") {
        const design = initNewFormNow.bbDesign;
        if (!design) return;
        const selectedPackages = design.packageIds.filter((_, i) => initNewFormNow.packageToggles[i] ?? true);
        const feStack = FE_STACK_OPTIONS[initNewFormNow.feStackIndex]?.value ?? "react";
        const projectName = initNewFormNow.nameInput.trim();
        const commercial = initNewFormNow.allowCommercial;
        const replayInputs = {
          projectName,
          feStack,
          bbTemplate: design.template,
          eePackages: selectedPackages,
          commercial,
        };
        void runScaffoldAttempt(replayInputs);
        return;
      }
      return;
    }
    // Task 6.2a — BB template picker step
    if (initNewFormNow.step === "bb-template") {
      if (isEscapeKey(key)) {
        setInitNewForm((s) => (s ? { ...s, step: "fe-stack" } : s));
        return;
      }
      if (key.name === "up") {
        setInitNewForm((s) => (s ? { ...s, bbTemplateIndex: Math.max(0, s.bbTemplateIndex - 1) } : s));
        return;
      }
      if (key.name === "down") {
        setInitNewForm((s) =>
          s ? { ...s, bbTemplateIndex: Math.min(BB_TEMPLATE_OPTIONS.length - 1, s.bbTemplateIndex + 1) } : s,
        );
        return;
      }
      if (key.name === "return") {
        const feStack = FE_STACK_OPTIONS[initNewFormNow.feStackIndex]?.value ?? "react";
        const bbTemplate = BB_TEMPLATE_OPTIONS[initNewFormNow.bbTemplateIndex]?.info;
        const projectName = initNewFormNow.nameInput.trim();
        const replayInputs = { projectName, feStack, bbTemplate };
        void runScaffoldAttempt(replayInputs);
        return;
      }
      return;
    }
    // Error step — R retries with stored inputs (no debate re-run); any
    // other key dismisses. running ignores keys; done dismisses too.
    if (initNewFormNow.step === "error") {
      if (
        initNewFormNow.errorRetryable &&
        initNewFormNow.replayInputs &&
        (key.name === "r" || key.sequence === "r" || key.sequence === "R")
      ) {
        void runScaffoldAttempt(initNewFormNow.replayInputs);
        return;
      }
      setInitNewForm(null);
      return;
    }
    if (initNewFormNow.step === "done") {
      setInitNewForm(null);
      return;
    }
    return;
  }
  return PASS;
}
