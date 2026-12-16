import { afterEach, describe, expect, it } from "vitest";
import { attachReminderToMessages, StickyAnnotations } from "../scope-reminder.js";

type Msg = Record<string, unknown>;

const user = (text: string): Msg => ({ role: "user", content: text });
const call = (id: string, toolName = "read_file"): Msg => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName, input: { file_path: `${id}.ts` } }],
});
const result = (id: string, output: unknown = { type: "text", value: `contents of ${id}` }): Msg => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: "read_file", output }],
});

/** Index of the tool message carrying `toolCallId`. */
function toolIndex(messages: ReadonlyArray<Msg>, toolCallId: string): number {
  return messages.findIndex(
    (m) =>
      m.role === "tool" &&
      Array.isArray(m.content) &&
      (m.content as Msg[]).some((p) => p.type === "tool-result" && p.toolCallId === toolCallId),
  );
}

const ORIGINAL_FLAG = process.env.MUONROI_STICKY_ANNOTATIONS;
afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.MUONROI_STICKY_ANNOTATIONS;
  else process.env.MUONROI_STICKY_ANNOTATIONS = ORIGINAL_FLAG;
});

describe("StickyAnnotations", () => {
  it("attach returns exactly what attachReminderToMessages returns", () => {
    const step1 = [user("task"), call("a"), result("a")];
    const sticky = new StickyAnnotations();
    expect(JSON.stringify(sticky.attach(step1, "[step 1 mirror] x"))).toBe(
      JSON.stringify(attachReminderToMessages(step1, "[step 1 mirror] x")),
    );
  });

  it("step 2 request keeps step 1's annotated prefix byte-identical", () => {
    const sticky = new StickyAnnotations();
    // Step 1: the SDK hands back its own (annotation-free) history.
    const step1Input = [user("task"), call("a"), result("a")];
    const step1Sent = sticky.attach(
      sticky.attach(sticky.reapply(step1Input), "[scope-check step 1]"),
      "[step 1 mirror] one call",
    );

    // Step 2: SDK history again carries NO annotation, plus one new pair.
    const step2Input = [...step1Input, call("b"), result("b")];
    const step2Sent = sticky.attach(sticky.reapply(step2Input), "[step 2 mirror] two calls");

    const cut = toolIndex(step1Sent, "a");
    expect(cut).toBe(2);
    expect(JSON.stringify(step2Sent.slice(0, cut + 1))).toBe(JSON.stringify(step1Sent.slice(0, cut + 1)));
    // And the new annotation landed on the new tail only.
    expect(JSON.stringify(step2Sent[4])).toContain("[step 2 mirror] two calls");
    expect(JSON.stringify(step2Sent[2])).not.toContain("[step 2 mirror]");
  });

  it("keeps the byte format for content-array and json outputs", () => {
    const sticky = new StickyAnnotations();
    const contentOut = { type: "content", value: [{ type: "text", text: "mcp body" }] };
    const jsonOut = { type: "json", value: { ok: true } };
    const step1Input = [user("task"), call("c"), result("c", contentOut)];
    const step1Sent = sticky.attach(step1Input, "note-c");
    const step2Input = [...step1Input, call("j"), result("j", jsonOut)];
    const step2Sent = sticky.attach(sticky.reapply(step2Input), "note-j");
    const step3Input = [...step2Input, call("k"), result("k")];
    const step3Sent = sticky.reapply(step3Input);

    expect(JSON.stringify(step2Sent.slice(0, 3))).toBe(JSON.stringify(step1Sent));
    expect(JSON.stringify(step3Sent.slice(0, 5))).toBe(JSON.stringify(step2Sent));
  });

  it("reapply is idempotent", () => {
    const sticky = new StickyAnnotations();
    const step1Input = [user("task"), call("a"), result("a")];
    sticky.attach(sticky.attach(step1Input, "first"), "second");
    const step2Input = [...step1Input, call("b"), result("b")];
    const once = sticky.reapply(step2Input);
    const twice = sticky.reapply(once);
    expect(twice).toBe(once);
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
    // The reminders appear exactly once each, in the original order.
    const text = JSON.stringify(once[2]);
    expect(text.split("first").length - 1).toBe(1);
    expect(text.split("second").length - 1).toBe(1);
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
  });

  it("reapply after a fresh attach on the same message does not reorder", () => {
    // A restarted streamText call in the same turn can hand back the same
    // tail: reapply first, then attach, and a second reapply is a no-op.
    const sticky = new StickyAnnotations();
    const input = [user("task"), call("a"), result("a")];
    const firstSent = sticky.attach(input, "old");
    const secondSent = sticky.attach(sticky.reapply(input), "new");
    const outputValue = (m: Msg) => ((m.content as Msg[])[0]!.output as { value: string }).value;
    expect(outputValue(firstSent[2]!)).toBe("contents of a\n\nold");
    expect(outputValue(secondSent[2]!)).toBe("contents of a\n\nold\n\nnew");
    expect(sticky.reapply(secondSent)).toBe(secondSent);
  });

  it("returns the input by identity when nothing was recorded", () => {
    const sticky = new StickyAnnotations();
    const input = [user("task"), call("a"), result("a")];
    expect(sticky.reapply(input)).toBe(input);
  });

  it("skips ids no longer present (compacted away)", () => {
    const sticky = new StickyAnnotations();
    sticky.attach([user("task"), call("gone"), result("gone")], "gone-note");
    const later = [user("task"), call("b"), result("b")];
    expect(sticky.reapply(later)).toBe(later);
  });

  it("skips a result the compactor rewrote to a stub (same id, different output)", () => {
    const sticky = new StickyAnnotations();
    sticky.attach([user("task"), call("a"), result("a")], "a-note");
    const stub = { type: "text", value: "[earlier tool_result for tool=read_file (id=a) — 15 chars elided]" };
    const later = [user("task"), call("a"), result("a", stub), call("b"), result("b")];
    expect(sticky.reapply(later)).toBe(later);
  });

  it("fallback system-message path records nothing", () => {
    const sticky = new StickyAnnotations();
    const tailUser = [user("task"), call("a"), result("a"), user("steer")];
    const sent = sticky.attach(tailUser, "sys-note");
    expect(sent[sent.length - 1]).toEqual({ role: "system", content: "sys-note" });
    const later = [...tailUser, call("b"), result("b")];
    expect(sticky.reapply(later)).toBe(later);
  });

  it("does not mutate the input messages", () => {
    const sticky = new StickyAnnotations();
    const input = [user("task"), call("a"), result("a")];
    const before = JSON.stringify(input);
    sticky.attach(input, "n1");
    const step2 = [...input, call("b"), result("b")];
    const step2Before = JSON.stringify(step2);
    sticky.reapply(step2);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(step2)).toBe(step2Before);
  });

  it("kill switch MUONROI_STICKY_ANNOTATIONS=0 restores the transient behaviour", () => {
    process.env.MUONROI_STICKY_ANNOTATIONS = "0";
    const sticky = new StickyAnnotations();
    const step1Input = [user("task"), call("a"), result("a")];
    expect(JSON.stringify(sticky.attach(step1Input, "note"))).toBe(
      JSON.stringify(attachReminderToMessages(step1Input, "note")),
    );
    const step2Input = [...step1Input, call("b"), result("b")];
    const step2Sent = sticky.reapply(step2Input);
    expect(step2Sent).toBe(step2Input);
    expect(JSON.stringify(step2Sent)).not.toContain("note");
  });
});

describe("StickyAnnotations — retained size and dedupe (Task 4b fix round 1)", () => {
  const GUIDANCE = '[Native completion scope; artifact facts]\n{"phase":"plan"}\nReport completed scope.';

  /** Drive N main-loop-like steps: reapply, unique mirror, identical guidance. */
  function runSteps(sticky: StickyAnnotations, n: number): Msg[] {
    let history: Msg[] = [user("task")];
    let sent: Msg[] = history;
    for (let step = 1; step <= n; step++) {
      history = [...history, call(`s${step}`), result(`s${step}`)];
      const base = sticky.reapply(history);
      const mirrored = sticky.attach(base, `[step ${step} mirror] ${step} call(s)`);
      sent = sticky.attach(mirrored, GUIDANCE);
    }
    return sent;
  }
  const countOf = (msgs: ReadonlyArray<Msg>, needle: string) =>
    JSON.stringify(msgs).split(JSON.stringify(needle).slice(1, -1)).length - 1;

  it("N steps with unchanged guidance retain exactly one copy (interleaved with a changing mirror)", () => {
    const sticky = new StickyAnnotations();
    const sent = runSteps(sticky, 5);
    expect(countOf(sent, GUIDANCE)).toBe(1);
    for (let step = 1; step <= 5; step++) expect(countOf(sent, `[step ${step} mirror]`)).toBe(1);
  });

  it("re-attaches an identical note once the retained copy was stubbed away", () => {
    const sticky = new StickyAnnotations();
    sticky.attach([user("task"), call("a"), result("a")], GUIDANCE);
    const stub = { type: "text", value: "[earlier tool_result (id=a) elided]" };
    const later = [user("task"), call("a"), result("a", stub), call("b"), result("b")];
    const sent = sticky.attach(sticky.reapply(later), GUIDANCE);
    expect(countOf(sent, GUIDANCE)).toBe(1);
    expect(JSON.stringify(sent[4])).toContain("Report completed scope.");
  });

  it("kill switch keeps attaching identical notes every step (legacy)", () => {
    process.env.MUONROI_STICKY_ANNOTATIONS = "0";
    const sticky = new StickyAnnotations();
    const history = [user("task"), call("a"), result("a")];
    expect(JSON.stringify(sticky.attach(history, GUIDANCE))).toBe(
      JSON.stringify(attachReminderToMessages(history, GUIDANCE)),
    );
    expect(JSON.stringify(sticky.attach(history, GUIDANCE))).toBe(
      JSON.stringify(attachReminderToMessages(history, GUIDANCE)),
    );
  });

  it("retainedChars counts the annotation text reapply would carry for ids present", () => {
    const sticky = new StickyAnnotations();
    const step1 = [user("task"), call("a"), result("a")];
    sticky.attach(sticky.attach(step1, "first"), "second-note");
    const bare = [...step1, call("b"), result("b")];
    const expected = "\n\nfirst".length + "\n\nsecond-note".length;
    expect(sticky.retainedChars(bare)).toBe(expected);
    // Same answer on the annotated view, and it equals the real size difference.
    const annotated = sticky.reapply(bare);
    expect(sticky.retainedChars(annotated)).toBe(expected);
    const lenOf = (m: Msg) => ((m.content as Msg[])[0]!.output as { value: string }).value.length;
    expect(lenOf(annotated[2]!) - lenOf(bare[2]!)).toBe(expected);
  });

  it("retainedChars is 0 for stubbed / absent ids and under the kill switch", () => {
    const sticky = new StickyAnnotations();
    sticky.attach([user("task"), call("a"), result("a")], "note");
    expect(sticky.retainedChars([user("task"), call("b"), result("b")])).toBe(0);
    const stub = { type: "text", value: "stub" };
    expect(sticky.retainedChars([user("task"), call("a"), result("a", stub)])).toBe(0);
    process.env.MUONROI_STICKY_ANNOTATIONS = "0";
    const off = new StickyAnnotations();
    const msgs = [user("task"), call("a"), result("a")];
    off.attach(msgs, "note");
    expect(off.retainedChars(msgs)).toBe(0);
  });
});
