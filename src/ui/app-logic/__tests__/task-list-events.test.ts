import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskListSnapshot } from "../../../types/index.js";
import { createTaskListEvents } from "../turn/task-list-events.js";
const pending: TaskListSnapshot = {
  items: [{ id: "one", subject: "Read", status: "pending" }],
  counts: { completed: 0, inProgress: 0, pending: 1, total: 1 },
  ts: 1,
};
function panel() {
  let state: TaskListSnapshot | null = null;
  const timer = { current: null as NodeJS.Timeout | null };
  const events = createTaskListEvents({
    taskListClearTimerRef: timer,
    setTaskListSnapshot(update) {
      state = typeof update === "function" ? update(state) : update;
    },
  });
  return { events, timer, read: () => state };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
it("completes pending tasks and hides exactly two seconds later", () => {
  const { events, timer, read } = panel();
  events.complete();
  expect(timer.current).toBeNull();
  events.update(pending);
  events.complete();
  expect(read()?.items[0]?.status).toBe("completed");
  expect(read()?.counts).toEqual({ completed: 1, inProgress: 0, pending: 0, total: 1 });
  vi.advanceTimersByTime(1999);
  events.complete();
  expect(read()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(read()).toBeNull();
  expect(timer.current).toBeNull();
});
it("cancels an explicit completion timer on fresh work or a new turn", () => {
  const { events, timer, read } = panel();
  const done: TaskListSnapshot = {
    items: [{ ...pending.items[0]!, status: "completed" }],
    counts: { completed: 1, pending: 0, inProgress: 0, total: 1 },
    ts: 2,
  };
  events.update(done);
  expect(timer.current).not.toBeNull();
  events.update(pending);
  vi.advanceTimersByTime(2500);
  expect(read()).toBe(pending);
  events.update(done);
  events.cancelDismissal();
  vi.advanceTimersByTime(2500);
  expect(read()).toBe(done);
});
