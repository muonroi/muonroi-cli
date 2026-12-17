import { describe, expect, it } from "vitest";
import { appendReminderToToolOutput } from "../scope-reminder.js";

describe("appendReminderToToolOutput keeps error-* output types", () => {
  it("error-json becomes error-text (a failed tool result must not be laundered into success text)", () => {
    const out = appendReminderToToolOutput({ type: "error-json", value: { message: "boom" } }, "REMINDER") as {
      type: string;
      value: string;
    };
    expect(out.type).toBe("error-text");
    expect(out.value).toBe(`${JSON.stringify({ message: "boom" })}\n\nREMINDER`);
  });

  it("error-text keeps its type; json still degrades to text", () => {
    expect(appendReminderToToolOutput({ type: "error-text", value: "bad" }, "R")).toEqual({
      type: "error-text",
      value: "bad\n\nR",
    });
    expect(appendReminderToToolOutput({ type: "json", value: { a: 1 } }, "R")).toEqual({
      type: "text",
      value: `${JSON.stringify({ a: 1 })}\n\nR`,
    });
  });
});
