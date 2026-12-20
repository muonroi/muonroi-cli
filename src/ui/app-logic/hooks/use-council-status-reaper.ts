/**
 * hooks/use-council-status-reaper.ts — one job: reap finished council status rows once their hold window
 * has passed, so a completed row clears from the status list.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import { reapStatuses } from "../../components/council-status-list.js";
import type { CouncilStatusData } from "../../../types/index.js";

export interface CouncilStatusReaperParams {
  councilDoneAtRef: RefObject<Map<string, number>>;
  councilStatuses: CouncilStatusData[];
  setCouncilStatuses: Dispatch<SetStateAction<CouncilStatusData[]>>;
}

export function useCouncilStatusReaper(params: CouncilStatusReaperParams) {
  const { councilDoneAtRef, councilStatuses, setCouncilStatuses } = params;
  // Reap completed status rows after their hold window so the row clears.
  // biome-ignore lint/correctness/useExhaustiveDependencies: councilDoneAtRef, setCouncilStatuses are stable setter/ref/callback from useCouncilViewState/useCouncilRoundsState; deps kept byte-identical (hook-contract test)
  useEffect(() => {
    if (councilStatuses.length === 0) return;
    const id = setInterval(() => {
      setCouncilStatuses((prev) => {
        const next = reapStatuses(prev, councilDoneAtRef.current, Date.now());
        if (next.length === prev.length) return prev;
        for (const s of prev) {
          if (!next.includes(s)) councilDoneAtRef.current.delete(s.statusId);
        }
        return next;
      });
    }, 500);
    return () => clearInterval(id);
  }, [councilStatuses.length]);
}
