// worker-review-tools.ts — one job: bind a review worker's tools to its review target. The
// retrieve_tool_result override reads only the bound job's saved artifacts (and the manifest the
// prompt cites); verification_run / read_file / grep / lsp_query accept only explicit paths
// inside the reviewed workspace and record every call as review evidence. Moved from
// StreamRunner.setup; never imports stream-runner.ts.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ToolSet } from "ai";
import type { ReviewToolEvidence, TaskRequest } from "../types/index";
import { logger } from "../utils/logger.js";
import { readReviewArtifact } from "./delegations.js";
import { filterReviewTools } from "./orchestration-policy.js";

/**
 * Replace retrieve_tool_result (in place) with a reader bound to the review target and return the
 * host artifact manifest for the prompt (the default text when there is no bound job).
 */
export async function bindReviewArtifactTool(
  nativeChildTools: ToolSet,
  request: TaskRequest,
  { childCwd, reviewEvidence }: { childCwd: string; reviewEvidence: ReviewToolEvidence[] },
): Promise<string> {
  let reviewArtifactManifest = "No host-bound raw artifacts available. Report missing evidence explicitly.";
  if (request.reviewOf && nativeChildTools.retrieve_tool_result) {
    const binding = request.reviewOf;
    if (request.artifactJobPath) {
      const manifest = await readReviewArtifact(request.artifactJobPath, binding);
      reviewArtifactManifest = manifest.output;
    }
    nativeChildTools.retrieve_tool_result = {
      ...nativeChildTools.retrieve_tool_result,
      description:
        "Read raw host-saved tool evidence from your assigned review target only. Use tool_call_id from the host manifest below, not a resultVersion/digest. No external filesystem path, other job, cache or semantic EE fallback. Default4000-character pages; max_chars=256..24000 and chunk_index>=0. This corroborates saved output, not a new test execution.",
      execute: async (input: any) => {
        const limit = input?.max_chars ?? 4000,
          chunk = input?.chunk_index ?? 0;
        const valid =
          request.artifactJobPath &&
          typeof input?.tool_call_id === "string" &&
          (!input.view || input.view === "result") &&
          Number.isSafeInteger(limit) &&
          limit >= 256 &&
          limit <= 24000 &&
          Number.isSafeInteger(chunk) &&
          chunk >= 0 &&
          Number.isSafeInteger(chunk * limit);
        const result = valid
          ? await readReviewArtifact(request.artifactJobPath!, binding, input.tool_call_id, chunk * limit, limit)
          : {
              success: false,
              output:
                "artifact_refused: use a host-bound review, tool_call_id from its manifest, view=result, max_chars=256..24000 and chunk_index>=0.",
            };
        const artifact = "artifact" in result ? result.artifact : undefined;
        reviewEvidence.push({
          tool: "retrieve_tool_result",
          success: result.success && !!artifact,
          scope: artifact ? "worker-artifact" : "unknown",
          artifact,
          input,
          cwd: childCwd,
          outputPreview: result.output.slice(0, 1600),
          outputDigest: createHash("sha256").update(result.output).digest("hex"),
          completedAt: new Date().toISOString(),
        });
        return JSON.stringify(result);
      },
    };
  }
  return reviewArtifactManifest;
}

/** The review tool grant, each evidence tool wrapped to refuse paths outside the workspace. */
export function bindReviewEvidenceTools(
  childBaseTools: ToolSet,
  childBaseToolsRaw: ToolSet,
  { childCwd, reviewEvidence }: { childCwd: string; reviewEvidence: ReviewToolEvidence[] },
): ToolSet {
  const childTools = filterReviewTools(childBaseTools, childBaseTools);
  for (const name of ["verification_run", "read_file", "grep", "lsp_query"] as const) {
    const granted = childTools[name];
    const execute = name === "verification_run" ? childBaseToolsRaw[name]?.execute : granted?.execute;
    if (!execute || !granted) continue;
    childTools[name] = {
      ...granted,
      execute: async (input: any, context: any) => {
        let resolvedPaths: string[] = [];
        try {
          const root = realpathSync(childCwd);
          if (name === "verification_run" && input?.cwd && realpathSync(resolve(childCwd, input.cwd)) !== root)
            throw new Error("Review verification workspace is fixed.");
          const paths =
            name === "verification_run"
              ? input?.files
              : name === "grep"
                ? [input?.path ?? "."]
                : name === "lsp_query"
                  ? [input?.filePath]
                  : Array.isArray(input?.file_paths) && input.file_paths.length
                    ? input.file_paths.map((p: any) => (typeof p === "string" ? p : p?.file_path))
                    : [input?.file_path];
          if (!Array.isArray(paths) || !paths.length) throw new Error("No explicit workspace evidence path.");
          resolvedPaths = paths.map((p: unknown) => {
            if (typeof p !== "string" || !p.trim()) throw new Error("Missing evidence path.");
            const file = realpathSync(resolve(childCwd, p));
            const rel = relative(root, file);
            if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
              throw new Error("Evidence path is outside the reviewed workspace.");
            return file;
          });
        } catch (err) {
          const output = `workspace_scope_refused: ${err instanceof Error ? err.message : String(err)}`;
          logger.file("warn", "orchestrator", "Review evidence path refused", { tool: name, error: String(err) });
          reviewEvidence.push({
            tool: name,
            success: false,
            scope: "unknown",
            input,
            cwd: childCwd,
            resolvedPaths,
            outputPreview: output,
            outputDigest: createHash("sha256").update(output).digest("hex"),
            completedAt: new Date().toISOString(),
          });
          return JSON.stringify({ success: false, output });
        }
        const result = await execute(name === "verification_run" ? { ...input, cwd: childCwd } : input, context);
        let success =
          typeof result === "string" && result.trim().length > 0 && !/^ERROR:|^error:|"error"\s*:/i.test(result);
        let output = typeof result === "string" ? result : JSON.stringify(result);
        let exitCode: number | null | undefined;
        try {
          if (typeof result === "string" && result.trim().startsWith("{")) {
            const parsed = JSON.parse(result);
            if (typeof parsed.output === "string") output = parsed.output;
            if (typeof parsed.success === "boolean") success = parsed.success;
            else if (name === "verification_run") success = false;
          } else if (name === "verification_run") success = false;
        } catch (err) {
          logger.file("warn", "orchestrator", "Native review evidence could not be parsed", {
            tool: name,
            error: String(err),
          });
          if (name === "verification_run") success = false;
        }
        const exit = name === "verification_run" ? /\bexit=(null|-?\d+)/.exec(output) : null;
        if (exit) exitCode = exit[1] === "null" ? null : Number(exit[1]);
        reviewEvidence.push({
          tool: name,
          success,
          scope: "workspace",
          resolvedPaths,
          input,
          cwd: childCwd,
          exitCode,
          outputPreview: output.slice(0, 1600),
          outputDigest: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
          completedAt: new Date().toISOString(),
        });
        return result;
      },
    };
  }
  return childTools;
}
