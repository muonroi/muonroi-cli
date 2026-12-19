/**
 * keys/point-to-existing.ts — one job: handle keys while the point-to-existing-project form owns
 * the keyboard (path entry, then adopting the project and continuing the /ideal run).
 */
import type { KeyEvent } from "@opentui/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { PASS } from "./pass.js";
import type { PointToExistingFormState } from "../../components/point-to-existing-form-card.js";
import { modalOwnsKeyboard, type ModalSurfaceId } from "../../modal-focus.js";
import { isEscapeKey } from "../../utils/modal.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { buildAdoptExistingContinuationPrompt } from "../../../scaffold/continuation-prompt.js";
import { detectExistingProjectRecipe, pointToExisting } from "../../../scaffold/point-to-existing.js";
import { logUIInteraction } from "../../../storage/index.js";

export interface PointToExistingKeyCtx {
  agent: Agent;
  originalIdealPromptRef: RefObject<string | null>;
  pointToExistingForm: PointToExistingFormState | null;
  processMessageRef: RefObject<
    (text: string, displayText?: string, internalActivity?: boolean | "autopilot") => Promise<void> | void
  >;
  sessionId: string | null;
  setPointToExistingForm: Dispatch<SetStateAction<PointToExistingFormState | null>>;
}

export function handlePointToExistingKey(
  key: KeyEvent,
  ctx: PointToExistingKeyCtx,
  modalOwnerNow: ModalSurfaceId | null,
): typeof PASS | undefined {
  const { agent, originalIdealPromptRef, pointToExistingForm, processMessageRef, sessionId, setPointToExistingForm } =
    ctx;
  // Point-to-existing form intercepts all input while it owns the keyboard.
  if (pointToExistingForm && modalOwnsKeyboard(modalOwnerNow, "point-to-existing-form")) {
    if (pointToExistingForm.step === "input") {
      if (isEscapeKey(key)) {
        setPointToExistingForm(null);
        return;
      }
      if (key.name === "return") {
        const rawPath = pointToExistingForm.pathInput.trim();
        if (!rawPath) {
          setPointToExistingForm((s) => (s ? { ...s, errorMessage: "Path cannot be empty." } : s));
          return;
        }
        setPointToExistingForm((s) => (s ? { ...s, step: "loading", errorMessage: null } : s));
        pointToExisting({
          path: rawPath,
          detectVerifyRecipe: async (cwd) => {
            // Filesystem recipe detection for the pointed-to project. The
            // orchestrator's LLM verify-detect runs against the SESSION cwd (via
            // this.bash.getCwd()), not this arbitrary path, so a pure-fs inference
            // is the correct detector here (see detectExistingProjectRecipe).
            // Previously stubbed to `return null` while the seam was deferred,
            // which left this recovery option permanently inert.
            try {
              return detectExistingProjectRecipe(cwd);
            } catch (err) {
              console.error(`[point-to-existing] recipe detection failed for ${cwd}: ${(err as Error)?.message}`);
              return null;
            }
          },
        })
          .then((result) => {
            if (result.ok) {
              const adoptedDir = result.absolutePath;
              setPointToExistingForm((s) =>
                s ? { ...s, step: "done", resultPath: adoptedDir, errorMessage: null } : s,
              );
              // Re-enter the /ideal loop in the adopted project so the halted
              // run actually continues (mirrors the init_new resume seam:
              // switch the agent cwd, then re-dispatch the original request as a
              // fresh turn). Without this the card only reported "done" and the
              // run stayed halted. Deferred to setTimeout so the "done" frame
              // paints before the continuation turn takes over input.
              const originalPrompt = originalIdealPromptRef.current;
              if (originalPrompt) {
                setTimeout(() => {
                  try {
                    agent.setCwd(adoptedDir);
                  } catch (err) {
                    console.error(`[point-to-existing] setCwd(${adoptedDir}) failed: ${(err as Error)?.message}`);
                  }
                  logUIInteraction(sessionId, {
                    subtype: "point_to_existing_resume",
                    data: { projectDir: adoptedDir, originalPrompt },
                  });
                  originalIdealPromptRef.current = null;
                  setPointToExistingForm(null);
                  void processMessageRef.current(
                    buildAdoptExistingContinuationPrompt({ originalPrompt, projectDir: adoptedDir }),
                    "(resuming /ideal in existing project)",
                  );
                }, 500);
              }
            } else if (result.reason === "not_a_dir") {
              setPointToExistingForm((s) =>
                s ? { ...s, step: "input", errorMessage: "Path does not exist or is not a directory." } : s,
              );
            } else {
              // no_recipe
              setPointToExistingForm((s) =>
                s
                  ? {
                      ...s,
                      step: "error",
                      errorMessage:
                        "No verify recipe found at " +
                        result.absolutePath +
                        ". Try a different directory or pick 'Init new' instead.",
                    }
                  : s,
              );
            }
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            setPointToExistingForm((s) => (s ? { ...s, step: "error", errorMessage: msg } : s));
          });
        return;
      }
      if (key.name === "backspace" || key.name === "delete") {
        setPointToExistingForm((s) => (s ? { ...s, pathInput: s.pathInput.slice(0, -1), errorMessage: null } : s));
        return;
      }
      if (key.sequence && !key.ctrl && !key.meta && key.sequence.length === 1) {
        setPointToExistingForm((s) => (s ? { ...s, pathInput: s.pathInput + key.sequence, errorMessage: null } : s));
        return;
      }
      return;
    }
    // done / error — any key dismisses. loading ignores keys.
    if (pointToExistingForm.step === "done" || pointToExistingForm.step === "error") {
      setPointToExistingForm(null);
      return;
    }
    return;
  }
  return PASS;
}
