import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { attachReminderToMessages } from "../scope-reminder.js";
import { FOLDED_SYSTEM_PREFIX, foldMidConversationSystemMessages } from "../system-message-fold.js";
import { projectTaskContext, TaskContext } from "../task-context.js";

const history: ModelMessage[] = [
  { role: "system", content: "lead" },
  { role: "user", content: "build it" },
  { role: "assistant", content: "ok" },
  { role: "user", content: "continue" },
];
const ROOT = "Ship the whole W0 fold fix end to end";

function pinned(): TaskContext {
  const tc = new TaskContext("owner", process.cwd(), history);
  const r = tc.working.update({
    action: "update",
    expected_revision: tc.working.snapshot().revision,
    task_id: "t",
    goal: "wave",
    root_goal: ROOT,
  });
  expect(r.error).toBeUndefined();
  return tc;
}

// Mirrors tool-engine prepareStep order (attach -> project -> attach -> fold LAST, tool-engine.ts:2475-2483).
function chain(tc: TaskContext): ModelMessage[] {
  const withMirror = attachReminderToMessages(history, "mirror note");
  const projected = projectTaskContext(withMirror, tc);
  const scoped = attachReminderToMessages(projected, "scope guidance");
  return foldMidConversationSystemMessages(scoped);
}

const flat = (m: ModelMessage) => JSON.stringify(m.content);

describe("prepareStep chain fold", () => {
  it("A3: after attachReminderToMessages + projectTaskContext no non-leading system message remains", () => {
    const raw = attachReminderToMessages(projectTaskContext(attachReminderToMessages(history, "x"), pinned()), "y");
    expect(raw.some((m, i) => i > 0 && m.role === "system")).toBe(true); // premise: reminders re-create it
    const out = chain(pinned());
    expect(out.some((m, i) => i > 0 && m.role === "system")).toBe(false);
    expect(out.filter((m) => m.role === "system")).toHaveLength(1);
  });

  it("A4: pinned root_goal survives the fold", () => {
    const out = chain(pinned());
    const all = out.map(flat).join("\n");
    expect(all).toContain(ROOT);
    expect(all).toContain("scope guidance");
    expect(all).toContain(FOLDED_SYSTEM_PREFIX);
  });
});
