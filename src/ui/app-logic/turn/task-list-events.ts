/** Manage the task panel's snapshots and delayed dismissal for a single streamed turn. */
import type { TaskListSnapshot } from "../../../types/index.js";
import type { RunTurnCtx } from "./run-turn-ctx.js";

export function createTaskListEvents({
  setTaskListSnapshot,
  taskListClearTimerRef,
}: Pick<RunTurnCtx, "setTaskListSnapshot" | "taskListClearTimerRef">) {
  function cancelDismissal() {
    if (taskListClearTimerRef.current) {
      clearTimeout(taskListClearTimerRef.current);
      taskListClearTimerRef.current = null;
    }
  }
  function dismissLater() {
    taskListClearTimerRef.current = setTimeout(() => {
      setTaskListSnapshot(null);
      taskListClearTimerRef.current = null;
    }, 2000);
  }
  return {
    cancelDismissal,
    update(snapshot: TaskListSnapshot) {
      cancelDismissal();
      setTaskListSnapshot(snapshot);
      const { total, completed } = snapshot.counts;
      if (total > 0 && completed === total) dismissLater();
    },
    // A successful turn may finish without an explicit final todo_write.
    complete() {
      setTaskListSnapshot((prev) => {
        if (!prev || prev.items.every((it) => it.status === "completed")) return prev;
        const items = prev.items.map((it) =>
          it.status === "completed" ? it : { ...it, status: "completed" as const },
        );
        const total = items.length;
        cancelDismissal();
        dismissLater();
        return { items, counts: { completed: total, inProgress: 0, pending: 0, total }, ts: Date.now() };
      });
    },
  };
}
