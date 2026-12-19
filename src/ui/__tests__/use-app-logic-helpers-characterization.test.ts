/**
 * use-app-logic-helpers-characterization.test.ts — pins the CURRENT behaviour of
 * the pure module-scope helpers of use-app-logic.tsx before they move out (P1 UI
 * phase 1, Task 5): the secret-input sanitizers, the composer token helpers, the
 * custom-subagent slash parser and its prompt builder, the canned slash prompts
 * and the reserved built-in command set. use-app-logic.tsx has no unit coverage
 * (harness only), and these helpers are module-private, so each group is sliced
 * from the source and executed. A move that changes any output fails here.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { CustomSubagentConfig } from "../../utils/settings.js";
import {
  buildCustomSubagentSlashPrompt,
  COMMIT_PR_PROMPT,
  COMMIT_PUSH_PROMPT,
  parseCustomSubagentSlashCommand,
  REVIEW_PROMPT,
} from "../slash-builtins.js";
import { sanitizeSecretInput, stripControlBytes } from "../utils/secret-input.js";

const source = readFileSync(new URL("../use-app-logic.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** Slice [start of `from`, start of `to`) from the source, transpile, and return the named bindings. */
function load<T>(from: string, to: string, names: string[], text = source): T {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  if (start < 0 || end < start) throw new Error(`Could not locate ${from}`);
  const js = ts.transpileModule(text.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return new Function(`${js}\nreturn { ${names.join(", ")} };`)() as T;
}

const { getPasteBlockToken, getFileMentionToken } = load<{
  getPasteBlockToken: (block: { id: number; lines: number; isImage?: boolean }) => string;
  getFileMentionToken: (block: { id: number; path: string }) => string;
}>("function getPasteBlockToken(", "// HERO_ROWS extracted", ["getPasteBlockToken", "getFileMentionToken"]);

type Subagent = { name: string };
// The reserved set stays module-private in slash-builtins.ts, so it is still sliced from source.
const builtinsSource = readFileSync(new URL("../slash-builtins.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const slash = {
  REVIEW_PROMPT,
  COMMIT_PUSH_PROMPT,
  COMMIT_PR_PROMPT,
  parseCustomSubagentSlashCommand: (cmd: string, subagents: Subagent[]) =>
    parseCustomSubagentSlashCommand(cmd, subagents as CustomSubagentConfig[]),
  buildCustomSubagentSlashPrompt,
  ...load<{ BUILTIN_TYPED_SLASH_COMMANDS: Set<string> }>(
    "const BUILTIN_TYPED_SLASH_COMMANDS = ",
    "export function parseCustomSubagentSlashCommand(",
    ["BUILTIN_TYPED_SLASH_COMMANDS"],
    builtinsSource,
  ),
};

const ESC = String.fromCharCode(0x1b);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The reserved built-ins, in Set insertion order. */
const BUILTINS = [
  "/clear",
  "/providers",
  "/model",
  "/models",
  "/sandbox",
  "/remote-control",
  "/mcp",
  "/mcps",
  "/agents",
  "/agent",
  "/schedule",
  "/schedules",
  "/jobs",
  "/bg",
  "/quit",
  "/exit",
  "/q",
  "/update",
  "/review",
  "/verify",
  "/commit-push",
  "/commit-pr",
  "/wallet",
  "/btw",
  "/ideal",
  "/council",
  "/compact",
  "/expand",
  "/pin",
  "/pins",
  "/unpin",
  "/cost",
  "/ee",
  "/debug",
  "/provider",
];

describe("stripControlBytes / sanitizeSecretInput", () => {
  it("strips bracketed-paste guards with and without the ESC byte", () => {
    expect(stripControlBytes(`${ESC}[200~abc${ESC}[201~`)).toBe("abc");
    expect(stripControlBytes("[200~abc[201~")).toBe("abc");
    expect(stripControlBytes("[202~abc")).toBe("[202~abc");
  });

  it("strips C0 control bytes and DEL, keeps spaces, printable and non-ASCII text", () => {
    expect(stripControlBytes("a\x00b\x07c\td\ne\rf\x1fg\x7fh")).toBe("abcdefgh");
    expect(stripControlBytes("pass word ü ✓")).toBe("pass word ü ✓");
    expect(stripControlBytes("\x80\x9f")).toBe("\x80\x9f");
  });

  it("sanitizeSecretInput also removes every whitespace character", () => {
    expect(sanitizeSecretInput(`${ESC}[200~ sk-ab\tcd\r\n${ESC}[201~`)).toBe("sk-abcd");
    expect(sanitizeSecretInput("a b c　d")).toBe("abcd");
    expect(sanitizeSecretInput("")).toBe("");
  });
});

describe("composer token helpers", () => {
  it("renders paste-block tokens", () => {
    expect(getPasteBlockToken({ id: 3, lines: 9, isImage: true })).toBe("[Image #3]");
    expect(getPasteBlockToken({ id: 2, lines: 5, isImage: false })).toBe("[Pasted text #2 +5 lines]");
    expect(getPasteBlockToken({ id: 7, lines: 1 })).toBe("[Pasted text #7 +1 lines]");
  });

  it("renders file-mention tokens from the last / segment", () => {
    expect(getFileMentionToken({ id: 1, path: "src/ui/app.tsx" })).toBe("[File: app.tsx]");
    expect(getFileMentionToken({ id: 1, path: "README.md" })).toBe("[File: README.md]");
    expect(getFileMentionToken({ id: 1, path: "dir/" })).toBe("[File: dir/]");
    expect(getFileMentionToken({ id: 1, path: "a\\b.ts" })).toBe("[File: a\\b.ts]");
  });
});

describe("parseCustomSubagentSlashCommand", () => {
  const parse = slash.parseCustomSubagentSlashCommand;
  const agents: Subagent[] = [{ name: "rev" }, { name: "rev helper" }, { name: "ideal" }, { name: "Writer" }];

  it("ignores non-slash and empty commands", () => {
    expect(parse("rev go", agents)).toBeNull();
    expect(parse("/", agents)).toBeNull();
    expect(parse("   /   ", agents)).toBeNull();
  });

  it("never lets a subagent hijack a reserved built-in, whatever the case", () => {
    expect(parse("/ideal build it", agents)).toBeNull();
    expect(parse("/IDEAL build it", agents)).toBeNull();
    expect(parse("/review", [{ name: "review" }])).toBeNull();
  });

  it("prefers the longest matching name", () => {
    expect(parse("/rev helper do x", agents)).toEqual({ agentName: "rev helper", prompt: "do x" });
    expect(parse("/rev do x", agents)).toEqual({ agentName: "rev", prompt: "do x" });
  });

  it("matches exact name or name + space only, case-insensitively, returning the configured name", () => {
    expect(parse("/rev", agents)).toEqual({ agentName: "rev", prompt: "" });
    expect(parse("  /rev   go  ", agents)).toEqual({ agentName: "rev", prompt: "go" });
    expect(parse("/revx go", agents)).toBeNull();
    expect(parse("/rev\tgo", agents)).toBeNull();
    expect(parse("/writer draft", agents)).toEqual({ agentName: "Writer", prompt: "draft" });
  });

  it("slices the prompt by the untrimmed configured name length", () => {
    expect(parse("/rev go", [{ name: " rev " }])).toEqual({ agentName: " rev ", prompt: "o" });
  });

  it("does not mutate the subagent list", () => {
    const list = [{ name: "a" }, { name: "abc" }];
    parse("/abc x", list);
    expect(list.map((a) => a.name)).toEqual(["a", "abc"]);
  });
});

describe("buildCustomSubagentSlashPrompt", () => {
  it("renders the delegation prompt verbatim", () => {
    expect(slash.buildCustomSubagentSlashPrompt("rev", "check the diff")).toBe(
      [
        'Use the custom sub-agent "rev" for this task.',
        "",
        "Delegate the work with the `task` tool using:",
        '- `agent`: "rev"',
        "- `description`: a short summary of the work",
        "- `prompt`: a detailed prompt based on the user's request",
        "",
        "User request:",
        "check the diff",
      ].join("\n"),
    );
  });
});

describe("canned slash prompts and the reserved built-in set", () => {
  it("keeps the prompt texts byte-identical", () => {
    expect({
      review: [slash.REVIEW_PROMPT.length, sha256(slash.REVIEW_PROMPT)],
      commitPush: [slash.COMMIT_PUSH_PROMPT.length, sha256(slash.COMMIT_PUSH_PROMPT)],
      commitPr: [slash.COMMIT_PR_PROMPT.length, sha256(slash.COMMIT_PR_PROMPT)],
    }).toEqual({
      review: [975, "743993ed037f8298844883e585622faf9c860a15ab364bcfbd74bb08797f7e17"],
      commitPush: [528, "62c17bfae6914c4adf8d0cfce3d5316d877c7720842afb0e7ee82d2d7c6ca814"],
      commitPr: [630, "c778bbe65134b38a3effa89fe11cdc312096ae1e89e52c0e0cebf0e151d8d97d"],
    });
    expect(slash.REVIEW_PROMPT.split("\n")[0]).toBe(
      "Review all current changes in this repository. Follow these steps:",
    );
  });

  it("reserves exactly these commands, in this order", () => {
    expect([...slash.BUILTIN_TYPED_SLASH_COMMANDS]).toEqual(BUILTINS);
  });
});
