/**
 * One job: the vision-proxy tools for text-only models — analyze_image,
 * ask_vision_proxy (both bound to the cwd captured at registration),
 * vision_done and list_vision_cache.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import {
  analyzeImageFromSource,
  askVisionProxy,
  closeVisionSessionAndCache,
  listCachedImages,
  listOpenVisionSessions,
} from "../providers/mcp-vision-bridge.js";
import { mostRecentVisionSessionId } from "../providers/vision-session.js";
import type { BuiltinToolContext } from "./builtin-context.js";

export function buildAnalyzeImageTool(ctx: BuiltinToolContext, cwd: string): Tool {
  const { opts } = ctx;
  return dynamicTool({
    description:
      "Inspect an image and receive a <vision-observation> block — treat the result as your direct sight. " +
      "Use IMMEDIATELY when you encounter any image file (.png, .jpg, .gif, .webp, .svg, etc.) " +
      "or when the user references an image. Do not guess visual content. " +
      "Accepts file paths, data URIs, or base64 strings. " +
      "Optionally provide a question to focus the analysis (OCR, layout, specific UI element). " +
      "If details remain unclear, call ask_vision_proxy or ask the user for another screenshot.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        image_source: {
          type: "string",
          description: "File path to the image, a data URI (data:image/...), or raw base64 string",
        },
        question: {
          type: "string",
          description:
            "Optional specific question to focus the analysis (e.g. 'what text is in this image?', 'describe the layout')",
        },
      },
      required: ["image_source"],
    }),
    execute: async (input: any) => {
      return analyzeImageFromSource(input.image_source, input.question, cwd, undefined, opts?.sessionId);
    },
  });
}

export function buildAskVisionProxyTool(ctx: BuiltinToolContext, cwd: string): Tool {
  const { opts } = ctx;
  return dynamicTool({
    description:
      "Ask a follow-up about an image you are viewing (cached ID) or analyze a new file with a specific question. " +
      "Returns a <vision-observation> — respond as if you saw it yourself. " +
      "Use when any detail in a prior observation is unclear: zoom on a region, read text, compare colors, verify UI state. " +
      "Reference a cached image by ID (from list_vision_cache) or provide a file path for a new image.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "Your specific question about the image",
        },
        image_id_or_path: {
          type: "string",
          description:
            "Cached image ID (e.g. img_1) OR a file path to a new image. If omitted, uses the most recent image.",
        },
      },
      required: ["question"],
    }),
    execute: async (input: any) => {
      return askVisionProxy(input.question, input.image_id_or_path, cwd, undefined, opts?.sessionId);
    },
  });
}

export function buildVisionDoneTool(): Tool {
  return dynamicTool({
    description:
      "Release a vision sub-session when you no longer need to look at its image(s). " +
      "While a session is open the image stays loaded and ask_vision_proxy answers follow-ups " +
      "from what it already saw — cheap and consistent. Call this ONCE you have finished " +
      "reasoning about the image (before your final answer, or when the user moves on), " +
      "so the image bytes are freed. Omit vision_session_id to close the most recent session.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        vision_session_id: {
          type: "string",
          description:
            "Session id from the <vision-observation> block (e.g. vs_1a2b3c4d). Defaults to the most recent.",
        },
      },
    }),
    execute: async (input: any) => {
      const id = input?.vision_session_id ?? mostRecentVisionSessionId();
      if (!id) return "No open vision session to close.";
      return closeVisionSessionAndCache(id);
    },
  });
}

export function buildListVisionCacheTool(): Tool {
  return dynamicTool({
    description:
      "List all cached images available for ask_vision_proxy queries. " + "Shows image IDs, sources, labels, and ages.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {},
    }),
    execute: async () => {
      const cached = listCachedImages();
      if (cached.length === 0) {
        return "No cached images. Use analyze_image to analyze an image file, or take a screenshot with browser_take_screenshot.";
      }
      const open = listOpenVisionSessions();
      const openBlock =
        open.length > 0
          ? `\n\nOpen vision sessions (follow-ups are free — no re-read):\n${open
              .map(
                (s) =>
                  `${s.id}: ${s.imageCount} image(s) [${s.labels.join(", ")}], ${s.questionsAnswered} answered — close with vision_done`,
              )
              .join("\n")}`
          : "";
      return (
        cached
          .map((c) => `${c.id}: ${c.label} (${c.source}, ${c.age})${c.hasDescription ? " [analyzed]" : ""}`)
          .join("\n") + openBlock
      );
    },
  });
}
