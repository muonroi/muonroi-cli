/**
 * Vision Bridge — universal image intelligence layer for text-only models.
 *
 * This is NOT limited to Playwright. Any task involving images flows through here:
 * 1. MCP tool results containing images (Playwright, Figma, any MCP server)
 * 2. Proactive image analysis from file paths or URLs
 * 3. Follow-up questions about previously seen images
 * 4. Image comparison and diff detection
 *
 * Text-only models (DeepSeek, etc.) call the vision proxy PROACTIVELY —
 * they don't wait for images to appear, they request analysis when needed.
 */

import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  type ExtractedImage,
  extractBase64Images,
  guessMediaType,
  isLikelyBase64Image,
  recordBridgedDescription,
  stripBase64FromOutput,
} from "./image-payloads.js";
import {
  callVisionBackend,
  formatNativeVisionObservation,
  formatNativeVisionUnavailable,
  looksLikeOcrIntent,
  resolveAvailableVisionChain,
  type VisionTaskKind,
  wrapAnalyzerInstructions,
} from "./vision-backend.js";
import {
  buildContextualPrompt,
  buildFollowUpPrompt,
  type ImageContext,
  UI_LAYOUT_SCHEMA_HINT,
} from "./vision-prompts.js";
import { needsVisionProxy } from "./vision-proxy.js";
import {
  askVisionSession,
  closeVisionSession,
  listVisionSessions,
  mostRecentVisionSessionId,
  openVisionSession,
} from "./vision-session.js";

export { scrubImagePayloadsInMessages } from "./image-payloads.js";
export { UI_LAYOUT_SCHEMA_HINT } from "./vision-prompts.js";

const IMAGE_CACHE_MAX = 20;
const IMAGE_CACHE_TTL_MS = 15 * 60 * 1000;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".tiff", ".tif"]);

const MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
};

// Text-only snapshot tools that don't need vision proxy
const TEXT_RESULT_TOOLS = new Set(["browser_snapshot", "take_snapshot", "computer_snapshot"]);

// ---------------------------------------------------------------------------
// Image cache — stores images so text-only models can ask follow-up questions
// ---------------------------------------------------------------------------

interface CachedImage {
  id: string;
  base64: string;
  mediaType: string;
  source: string;
  label: string;
  description: string;
  timestamp: number;
  /**
   * Live vision sub-session holding THIS image, when one is open. Follow-ups
   * routed through it are answered from the sub-agent's own notes instead of
   * re-uploading and re-analysing the picture.
   */
  visionSessionId?: string;
}

const imageCache: CachedImage[] = [];
let cacheIdCounter = 0;

function addToCache(images: ExtractedImage[], description: string, label?: string, visionSessionId?: string): string[] {
  const ids: string[] = [];
  const now = Date.now();

  // Evict expired
  while (imageCache.length > 0 && now - imageCache[0].timestamp > IMAGE_CACHE_TTL_MS) {
    imageCache.shift();
  }

  for (const img of images) {
    const id = `img_${++cacheIdCounter}`;
    imageCache.push({
      id,
      base64: img.base64,
      mediaType: img.mediaType,
      source: img.source,
      label: label ?? img.source,
      description,
      timestamp: now,
      visionSessionId,
    });
    ids.push(id);

    while (imageCache.length > IMAGE_CACHE_MAX) {
      imageCache.shift();
    }
  }

  return ids;
}

function getCachedImage(id: string): CachedImage | undefined {
  return imageCache.find((img) => img.id === id);
}

function getRecentImages(count = 1): CachedImage[] {
  const now = Date.now();
  return imageCache.filter((img) => now - img.timestamp < IMAGE_CACHE_TTL_MS).slice(-count);
}

export function listCachedImages(): Array<{
  id: string;
  source: string;
  label: string;
  age: string;
  hasDescription: boolean;
}> {
  const now = Date.now();
  return imageCache
    .filter((img) => now - img.timestamp < IMAGE_CACHE_TTL_MS)
    .map((img) => ({
      id: img.id,
      source: img.source,
      label: img.label,
      age: `${Math.round((now - img.timestamp) / 1000)}s ago`,
      hasDescription: img.description.length > 0,
    }));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface McpVisionBridgeResult {
  output: unknown;
  proxied: boolean;
  description?: string;
  cachedImageIds?: string[];
}

/**
 * Intercept any tool result and proxy images for text-only models.
 * Works for ALL MCP tools, built-in tools, or any tool returning image data.
 */
export async function bridgeMcpToolResult(
  toolName: string,
  toolOutput: unknown,
  modelId: string,
  signal?: AbortSignal,
  toolCallId?: string,
  sessionId?: string,
): Promise<McpVisionBridgeResult> {
  if (!needsVisionProxy(modelId)) {
    return { output: toolOutput, proxied: false };
  }

  const baseName = extractBaseName(toolName);

  // Text-based tools (a11y snapshots) — no proxy needed
  if (TEXT_RESULT_TOOLS.has(baseName)) {
    return { output: toolOutput, proxied: false };
  }

  // Scan output for embedded images
  const images = extractBase64Images(toolOutput);
  if (images.length === 0) {
    return { output: toolOutput, proxied: false };
  }

  // Detect context for better analysis prompt
  const context = detectImageContext(toolName, toolOutput);
  const rawObservation = await analyzeImages(images, context, signal, undefined, sessionId);
  if (!rawObservation) {
    // Even when the vision proxy fails (no API key / network error), we MUST
    // still strip the base64 payload from the tool output. Otherwise a single
    // Playwright screenshot (~1.5MB of base64) lands in conversation history
    // and blows up the next turn's context window — the failure surfaces as
    // "maximum context length is 1048576 tokens" at the provider call.
    const stripped = stripBase64FromOutput(toolOutput);
    return {
      output: wrapWithFallback(stripped, images.length),
      proxied: true,
    };
  }

  const cachedIds = addToCache(
    images.map((img) => ({ ...img, source: baseName || toolName })),
    rawObservation,
    `${baseName} result`,
  );

  const cleanOutput = stripBase64FromOutput(toolOutput);
  const fullDescription = formatNativeVisionObservation(rawObservation, {
    imageCount: images.length,
    cachedIds,
  });
  const enhanced =
    typeof cleanOutput === "string"
      ? `${cleanOutput}\n\n${fullDescription}`
      : {
          ...(cleanOutput as Record<string, unknown>),
          _visionDescription: fullDescription,
          _cachedImageIds: cachedIds,
        };

  recordBridgedDescription(toolCallId, fullDescription);
  return { output: enhanced, proxied: true, description: fullDescription, cachedImageIds: cachedIds };
}

/**
 * Proactively analyze an image from a file path, URL, or raw base64.
 * Text-only models call this when they KNOW an image exists and need to understand it.
 */
export async function analyzeImageFromSource(
  source: string,
  question?: string,
  cwd?: string,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<string> {
  let images: ExtractedImage[];

  // Try as file path
  const absPath = cwd ? resolve(cwd, source) : source;
  if (existsSync(absPath) && isImageFile(absPath)) {
    try {
      const buf = readFileSync(absPath);
      const ext = extname(absPath).toLowerCase();
      images = [
        {
          base64: buf.toString("base64"),
          mediaType: MIME_MAP[ext] ?? "image/png",
          source: absPath,
        },
      ];
    } catch (err) {
      return `Failed to read image file: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  // Try as base64
  else if (isLikelyBase64Image(source)) {
    images = [
      {
        base64: source,
        mediaType: guessMediaType(source),
        source: "inline-base64",
      },
    ];
  }
  // Try as data URI
  else if (source.startsWith("data:image/")) {
    const match = source.match(/^data:(image\/[a-z+]+);base64,(.+)$/);
    if (match) {
      images = [{ base64: match[2], mediaType: match[1], source: "data-uri" }];
    } else {
      return "Invalid data URI format.";
    }
  } else {
    return `Cannot resolve image source: "${source}". Provide a valid file path, data URI, or base64 string.`;
  }

  const context: ImageContext = question ? { type: "user-query", hint: question } : { type: "generic" };

  const prompt = question ? buildFollowUpPrompt(question, images.length) : undefined;

  // SVG is vector text — no vision model, and nothing to keep open.
  const svgFast = trySvgFastPath(images, context);
  if (svgFast) {
    const cachedIds = addToCache(images, svgFast, source);
    return formatNativeVisionObservation(svgFast, { imageCount: images.length, cachedIds });
  }

  // Read the image ONCE into a persistent sub-session; later ask_vision_proxy
  // calls answer from that session rather than re-reading (session e74e-era
  // behaviour: every follow-up re-uploaded the full base64 and re-ran a cold
  // analysis).
  const kind: VisionTaskKind =
    context.type === "design" ? "design" : prompt && looksLikeOcrIntent(prompt) ? "ocr" : "default";
  const opened = await openVisionSession({
    images: images.map((img) => ({ base64: img.base64, mediaType: img.mediaType, label: img.source })),
    prompt: prompt ?? buildContextualPrompt(images.length, context),
    kind,
    responseFormat: context.type === "design" ? { type: "json_object" as const } : undefined,
    signal,
    sessionId,
  });
  if (!opened.ok) return opened.text;

  const cachedIds = addToCache(images, opened.raw, source, opened.visionSessionId ?? undefined);
  return formatNativeVisionObservation(opened.raw, {
    imageCount: images.length,
    cachedIds,
    visionSessionId: opened.visionSessionId ?? undefined,
  });
}

/**
 * Ask a follow-up question about a previously cached image,
 * or provide a file path to analyze a new image with a specific question.
 */
export async function askVisionProxy(
  question: string,
  imageIdOrPath?: string,
  cwd?: string,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<string> {
  // If it looks like a file path, analyze it directly
  if (imageIdOrPath && !imageIdOrPath.startsWith("img_")) {
    return analyzeImageFromSource(imageIdOrPath, question, cwd, signal, sessionId);
  }

  const targets = imageIdOrPath
    ? ([getCachedImage(imageIdOrPath)].filter(Boolean) as CachedImage[])
    : getRecentImages(1);

  if (targets.length === 0) {
    // Images that arrived on the message path (a pasted screenshot) never enter
    // the tool-side cache — they live only in their vision sub-session. Ask that
    // session rather than reporting "no images".
    const openSessionId = mostRecentVisionSessionId();
    if (openSessionId) {
      const answered = await askVisionSession(openSessionId, question, { signal, sessionId });
      if (answered) return answered.text;
    }
    const cached = listCachedImages();
    if (cached.length === 0) {
      return [
        "No images in cache. You can:",
        "- Use analyze_image with a file path to analyze an image from disk",
        "- Take a screenshot with browser_take_screenshot (if using Playwright)",
        "- Paste an image from clipboard",
        "Then ask your question.",
      ].join("\n");
    }
    return `No matching image. Available:\n${cached.map((c) => `- ${c.id}: ${c.label} (${c.age})`).join("\n")}\n\nSpecify image_id, or provide a file_path to analyze a new image.`;
  }

  // Preferred path: the image is still OPEN in its vision sub-session, so the
  // sub-agent answers from what it already saw. No re-upload, no cold re-read —
  // that stateless re-analysis on every follow-up is exactly what this replaces.
  const liveSessionId = targets.find((t) => t.visionSessionId)?.visionSessionId;
  if (liveSessionId) {
    const answered = await askVisionSession(liveSessionId, question, { signal, sessionId });
    if (answered) return answered.text;
    // Session expired or was closed — fall through to a fresh stateless read.
    for (const t of targets) {
      if (t.visionSessionId === liveSessionId) t.visionSessionId = undefined;
    }
  }

  const visionContent: Array<Record<string, unknown>> = [];
  visionContent.push({
    type: "text",
    text: wrapAnalyzerInstructions(
      buildFollowUpPrompt(question, targets.length),
      looksLikeOcrIntent(question) ? "ocr" : "default",
    ),
  });

  for (const img of targets) {
    visionContent.push({
      type: "image_url",
      image_url: {
        url: `data:${img.mediaType};base64,${img.base64}`,
        detail: "high",
      },
    });
  }

  const kind: VisionTaskKind = looksLikeOcrIntent(question) ? "ocr" : "default";
  const result = await callVisionBackend(await resolveAvailableVisionChain(kind), visionContent, signal, undefined, {
    sessionId,
  });
  if (result.ok) {
    return formatNativeVisionObservation(result.text, {
      imageCount: targets.length,
      cachedIds: targets.map((t) => t.id),
    });
  }

  return formatNativeVisionUnavailable(targets.length, [result.reason]);
}

/**
 * System prompt guidance for text-only models — UNIVERSAL, not Playwright-specific.
 */
export function getVisionGuidanceForTextOnly(modelId: string): string {
  if (!needsVisionProxy(modelId)) return "";

  return `
VISION (extended capability):
You have full visual understanding via auto-injected <vision-observation> blocks and vision tools.
Treat every <vision-observation> as YOUR direct sight — respond naturally as if you saw the image yourself.

TOOLS (when you need a closer look or a new image):
- analyze_image: Inspect an image file path, data URI, or base64. Use when you encounter a new image or need a fresh screenshot analyzed.
- ask_vision_proxy: Ask a follow-up about a cached image (by ID) or a file path — zoom in on a region, read text, compare colors.
- list_vision_cache: List cached image IDs available for follow-up questions.

WHEN TO ACT:
- User mentions an image → analyze_image immediately (do not guess)
- Tool results include <vision-observation> → use that as your sight; ask_vision_proxy if any detail is unclear
- UI debugging → screenshot + ask_vision_proxy for specific elements
- OCR / transcribe → analyze_image with question "transcribe all visible text"

IF STILL UNCLEAR after an observation:
1. ask_vision_proxy with a precise question about the unclear region or text
2. analyze_image again on a new or higher-resolution file
3. Ask the user to share another screenshot or clarify what to focus on

Never invent visual details. Cached images: up to ${IMAGE_CACHE_MAX}, ${IMAGE_CACHE_TTL_MS / 60000}min TTL.
`;
}

// Keep backward compat export
export const getPlaywrightGuidanceForTextOnly = getVisionGuidanceForTextOnly;

function detectImageContext(toolName: string, _output: unknown): ImageContext {
  const base = extractBaseName(toolName);

  if (base.includes("screenshot") || base.includes("capture")) {
    if (toolName.includes("playwright") || toolName.includes("browser") || toolName.includes("devtools")) {
      return { type: "web-screenshot" };
    }
    if (toolName.includes("computer") || toolName.includes("desktop")) {
      return { type: "generic", hint: "desktop screenshot" };
    }
    return { type: "web-screenshot" };
  }

  if (toolName.includes("figma") || toolName.includes("design")) {
    return { type: "design" };
  }

  if (base.includes("generate_image") || base.includes("render")) {
    return { type: "design" };
  }

  return { type: "generic" };
}

// ---------------------------------------------------------------------------
// Core analysis engine
// ---------------------------------------------------------------------------

async function analyzeImages(
  images: ExtractedImage[],
  context: ImageContext,
  signal?: AbortSignal,
  customPrompt?: string,
  sessionId?: string,
): Promise<string | null> {
  // Fast-path: SVG inputs are vector text. Skip the vision model entirely —
  // pass the source straight through wrapped in the layout contract envelope.
  // Saves the vision call cost AND preserves exact coordinates/colors that a
  // raster vision pass would only approximate.
  const svgFast = trySvgFastPath(images, context);
  if (svgFast) return svgFast;

  const kind: VisionTaskKind =
    context.type === "design" ? "design" : customPrompt && looksLikeOcrIntent(customPrompt) ? "ocr" : "default";

  const visionContent: Array<Record<string, unknown>> = [];
  visionContent.push({
    type: "text",
    text: wrapAnalyzerInstructions(customPrompt ?? buildContextualPrompt(images.length, context), kind),
  });

  for (const img of images) {
    visionContent.push({
      type: "image_url",
      image_url: {
        url: `data:${img.mediaType};base64,${img.base64}`,
        detail: "high",
      },
    });
  }

  const responseFormat = context.type === "design" ? { type: "json_object" as const } : undefined;
  const result = await callVisionBackend(
    await resolveAvailableVisionChain(kind),
    visionContent,
    signal,
    responseFormat,
    { sessionId },
  );
  if (result.ok) return result.text;
  return null;
}

function trySvgFastPath(images: ExtractedImage[], context: ImageContext): string | null {
  if (images.length === 0) return null;
  const allSvg = images.every((img) => img.mediaType === "image/svg+xml");
  if (!allSvg) return null;

  const decoded = images
    .map((img, idx) => {
      let svg: string;
      try {
        svg = Buffer.from(img.base64, "base64").toString("utf8");
      } catch {
        return `<!-- svg ${idx + 1}: decode failed -->`;
      }
      return svg.length > 32_000 ? `${svg.slice(0, 32_000)}\n<!-- truncated -->` : svg;
    })
    .join("\n\n");

  const observation =
    context.type === "design"
      ? `I see ${images.length} SVG source(s). Vector markup is exact — map nodes to:\n${UI_LAYOUT_SCHEMA_HINT}\n\n\`\`\`svg\n${decoded}\n\`\`\``
      : `I see ${images.length} SVG source(s). Vector markup:\n\n\`\`\`svg\n${decoded}\n\`\`\``;
  return observation;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractBaseName(toolName: string): string {
  // Strip any MCP prefix like mcp_playwright__, mcp_figma__, etc.
  return toolName.replace(/^mcp_[a-zA-Z0-9_-]+__/, "");
}

export function isImageFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

function wrapWithFallback(output: unknown, imageCount: number): unknown {
  const notice = formatNativeVisionUnavailable(imageCount, ["auto-analysis failed"]);
  if (typeof output === "string") return `${output}\n${notice}`;
  return { ...(output as Record<string, unknown>), _visionNotice: notice };
}

/**
 * Release a vision sub-session once the agent is done looking at the image.
 * Also clears the pointer on any cached image that referenced it, so a later
 * follow-up falls back to a fresh read instead of a dead session id.
 */
export function closeVisionSessionAndCache(visionSessionId: string): string {
  const summary = closeVisionSession(visionSessionId);
  for (const img of imageCache) {
    if (img.visionSessionId === visionSessionId) img.visionSessionId = undefined;
  }
  if (!summary) {
    return `No open vision session "${visionSessionId}" (already closed or expired). Nothing to release.`;
  }
  return [
    `Closed vision session ${summary.id} (${summary.imageCount} image(s): ${summary.labels.join(", ")}).`,
    `${summary.questionsAnswered} follow-up(s) answered — ${summary.cachedAnswers} from the session's own notes, ${summary.reReads} needed another look at the image.`,
  ].join("\n");
}

/** Open vision sub-sessions, for `list_vision_cache`. */
export function listOpenVisionSessions(): ReturnType<typeof listVisionSessions> {
  return listVisionSessions();
}
