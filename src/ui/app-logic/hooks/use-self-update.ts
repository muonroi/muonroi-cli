/**
 * hooks/use-self-update.ts — one job: self-update: run /update from the UI (guarded against a double run,
 * echoed into the transcript) and check for an update at boot, at most once a day (autoUpdate runs it).
 * Two contiguous runs of useAppLogic's hooks (the copy-flash timer and the API-key modal sit between
 * them), each called at its original spot; params keep their original names so every deps array reads
 * as before.
 */
import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { loadUserSettings, saveUserSettings } from "../../../utils/settings";
import { checkForUpdate, runUpdate, type UpdateCheckResult } from "../../../utils/update-checker";
import { buildAssistantEntry } from "../../utils/format.js";
import type { ChatEntry } from "../../../types/index.js";

export interface SelfUpdateParams {
  setIsUpdating: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setShowUpdateModal: Dispatch<SetStateAction<boolean>>;
  setUpdateOutput: Dispatch<SetStateAction<string | null>>;
  startupConfig: any;
}

export function useSelfUpdate(params: SelfUpdateParams) {
  const { setIsUpdating, setMessages, setShowUpdateModal, setUpdateOutput, startupConfig } = params;
  // Single entry point for running a self-update, shared by the /update command,
  // the startup UpdateModal's Enter, and a click on the "Update available"
  // banner. Guarded against a double-trigger while one is already running.
  const isUpdatingRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const runUpdateFromUi = useCallback(() => {
    if (isUpdatingRef.current) return;
    isUpdatingRef.current = true;
    setIsUpdating(true);
    setUpdateOutput(null);
    setShowUpdateModal(false);
    // Echo into the log too — the home-screen updateOutput banner only renders
    // on the splash screen, so an update from an active chat needs a log entry.
    // Not "checking" — on a linked source build this pulls, installs and
    // rebuilds, which takes a while and the old wording made it look hung.
    setMessages((prev) => [...prev, buildAssistantEntry("🔄 Updating — this can take a minute if a rebuild runs…")]);
    runUpdate(startupConfig.version).then((result) => {
      isUpdatingRef.current = false;
      setIsUpdating(false);
      const text = result.success ? result.output : `Update failed: ${result.output}`;
      setUpdateOutput(text);
      setMessages((prev) => [...prev, buildAssistantEntry(text)]);
    });
  }, [startupConfig.version]);
  return { runUpdateFromUi };
}

export interface UpdateCheckParams {
  setShowUpdateModal: Dispatch<SetStateAction<boolean>>;
  setUpdateInfo: Dispatch<SetStateAction<UpdateCheckResult | null>>;
  startupConfig: any;
}

export function useUpdateCheck(params: UpdateCheckParams) {
  const { setShowUpdateModal, setUpdateInfo, startupConfig } = params;
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  useEffect(() => {
    let cancelled = false;
    // Throttle the npm-registry check to once per day so we don't hammer it
    // every launch (and stay nice to free-tier registries / corporate proxies).
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const settings = loadUserSettings();
    const lastCheck = settings.lastUpdateCheck ?? 0;
    if (Date.now() - lastCheck < ONE_DAY_MS) return;

    checkForUpdate(startupConfig.version).then(async (result) => {
      if (cancelled) return;
      // Persist the attempt timestamp regardless of outcome (don't retry a
      // failed fetch dozens of times in one day).
      saveUserSettings({ lastUpdateCheck: Date.now() });
      if (!result?.hasUpdate) return;
      setUpdateInfo(result);
      // autoUpdate: skip the modal and just run the update silently.
      if (settings.autoUpdate === true) {
        try {
          await runUpdate(startupConfig.version);
        } catch {
          // Silent — surface in the modal as fallback.
          setShowUpdateModal(true);
        }
        return;
      }
      setShowUpdateModal(true);
    });
    return () => {
      cancelled = true;
    };
  }, [startupConfig.version]);
}
