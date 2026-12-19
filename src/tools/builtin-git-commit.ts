/**
 * One job: the git_commit tool — commit exactly the files this tool run wrote,
 * with the agent's own message.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import type { BuiltinToolContext } from "./builtin-context.js";
import { countUncommittedChanges, emptyLedgerRefusalMessage } from "./commit-ledger-refusal.js";

export function buildGitCommitTool(ctx: BuiltinToolContext): Tool {
  const { bash, fileTracker } = ctx;
  // git_commit — the agent commits its OWN work with a message IT writes.
  return dynamicTool({
    description:
      "Commit the files you have created/edited so far, with a commit message YOU write. Use this to commit each " +
      "cohesive, working chunk the moment it is finished — and after EACH step of a multi-step plan — instead of " +
      "leaving everything for one commit at the end. message: a clear conventional subject describing WHAT changed " +
      "(e.g. 'feat(auth): add token refresh'), optionally followed by a body — NOT a restatement of the request. " +
      "Only files you wrote via write_file/edit_file in this tool run are staged (excluded sensitive paths and CLI artifacts are omitted, and the " +
      "'Coding by - Muonroi-CLI' attribution line is appended automatically). No-op if none of your written files " +
      "have uncommitted changes.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "Conventional commit subject (optionally + body) describing what changed, authored by you.",
        },
      },
      required: ["message"],
    }),
    execute: async (input: any) => {
      const message = typeof input?.message === "string" ? input.message.trim() : "";
      if (message.length < 3) {
        return { success: false, output: "git_commit requires a non-empty commit message." };
      }
      const written = fileTracker.writtenPaths();
      if (written.length === 0) {
        // The ledger being empty says nothing about the repository — say so,
        // report the repo's real state, and name the route that works.
        return {
          success: false,
          output: emptyLedgerRefusalMessage(await countUncommittedChanges(bash.getCwd())),
        };
      }
      try {
        const { commitSpecificPaths } = await import("../orchestrator/auto-commit.js");
        const result = await commitSpecificPaths(bash.getCwd(), written, message);
        if (!result.committed) {
          if (result.reason === "not-a-repo") {
            return {
              success: false,
              committed: false,
              skipped: true,
              reason: result.reason,
              output:
                "No commit was created: the current directory is not a Git worktree (not-a-repo). " +
                "Continue the task without a commit. Do not retry git_commit until the Git workspace changes; " +
                "do not initialize a repository unless the user asks.",
            };
          }
          // G1: when the LSP quality gate blocked the commit, surface the
          // per-file errors so the agent can fix them and call git_commit again.
          // Tell the agent to FIX the errors — do NOT advertise the bypass
          // env here (that is a USER escape hatch; surfacing it to the agent
          // just invites it to circumvent the gate instead of fixing).
          const detail =
            result.reason === "lsp-errors"
              ? `\nStaged files have errors — fix them and call git_commit again:\n${result.detail ?? ""}`
              : result.reason === "outside-run-root"
                ? // Containment refusal — tell the agent WHY and what to do. Do NOT
                  // advertise the MUONROI_COMMIT_SCOPE bypass (a user escape hatch).
                  `\n${result.detail ?? ""}\nYour shell cwd left the directory this run was launched in. ` +
                  `\`cd\` back into it before writing files or committing.`
                : "";
          return { success: false, output: `No commit made (${result.reason}).${detail}` };
        }
        return { success: true, output: `Committed ${result.fileCount} file(s) → ${result.sha}` };
      } catch (e) {
        return { success: false, output: `git_commit failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  });
}
