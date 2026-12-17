import { describe, expect, it } from "vitest";
import { isStructuredStream, streamDisplayText } from "../display-transform";

const RECEIPT =
  "[Native Flow evidence: plan-review=pass; implementation-verification=recorded_pass; whole-task completion=unverified. These artifact facts do not certify the model's completion claim.]";

describe("streamDisplayText", () => {
  it("strips a trailing \\confidence{85} macro", () => {
    expect(streamDisplayText("Root cause: radix.\n\n\\confidence{85}")).toBe("Root cause: radix.");
  });

  it("strips the legacy completion receipt suffix", () => {
    expect(streamDisplayText(`Done.\n\n${RECEIPT}`)).toBe("Done.");
  });

  it("applies sanitizeContent (assistant: prefix, trim) and strips invisible chars", () => {
    expect(streamDisplayText("  assistant: hi​ there  ")).toBe("hi there");
  });

  it("projects a worker-messages notification the way the saved message does", () => {
    const raw =
      "[Worker messages jobId=j1 status=running]\n\nbody line\n\nReply to a question with delegation_send({id: jobId, message: answer, replyTo: messageId}). Messages do not verify or accept work.";
    expect(streamDisplayText(raw)).toBe("Worker j1 (running)\n\nbody line");
  });

  it("leaves ordinary text unchanged", () => {
    expect(streamDisplayText("line 1\nline 2")).toBe("line 1\nline 2");
  });
});

describe("isStructuredStream", () => {
  it("is true when the trimmed text starts with {", () => {
    expect(isStructuredStream('  {"steps":')).toBe(true);
  });

  it("is false for prose", () => {
    expect(isStructuredStream("Here is { a brace")).toBe(false);
    expect(isStructuredStream("")).toBe(false);
  });
});
