/** Extract and scrub embedded images and bound oversized tool output. */
import { logger } from "../utils/logger.js";

// 15 minutes

/**
 * Hard cap on a single tool-result output before persisting to history.
 *
 * Picked from observed pain: a `directory_tree` of node_modules (2.6MB) plus a
 * `bash` recursive find (1.3MB) in the same session pushed the next turn past
 * the 1M-token window. 200KB ≈ 50K tokens — large enough to carry useful
 * structured output (test results, schema dumps, big logs) but small enough
 * that ten of them in history won't overflow even a 512K-token model.
 *
 * Tunable via env so power users can widen for offline analysis sessions.
 */
const TOOL_OUTPUT_MAX_BYTES = (() => {
  const raw = process.env.MUONROI_TOOL_OUTPUT_MAX_BYTES;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 1024 ? parsed : 200_000;
})();
const TOOL_OUTPUT_HEAD_BYTES = Math.floor(TOOL_OUTPUT_MAX_BYTES * 0.7);
const TOOL_OUTPUT_TAIL_BYTES = Math.floor(TOOL_OUTPUT_MAX_BYTES * 0.2);

/**
 * Vision descriptions keyed by toolCallId. The streaming chunk handler bridges
 * `tr.output` for the live UI, but the AI SDK's `response.messages` contains
 * its own tool-result entries with the raw image bytes. Persisting those would
 * leave the next turn with `[image data removed]` and NO description, since
 * scrubImagePayloadsInMessages only strips bytes — it doesn't know what the
 * vision model said. We stash the description here at bridge-time so the scrub
 * pass can re-inject it.
 *
 * Trimmed opportunistically (LRU-ish) to keep this from leaking memory across
 * a long-running session.
 */
const bridgedDescriptions = new Map<string, string>();
const BRIDGED_DESCRIPTIONS_MAX = 64;

export function recordBridgedDescription(toolCallId: string | undefined, description: string): void {
  if (!toolCallId) return;
  if (bridgedDescriptions.size >= BRIDGED_DESCRIPTIONS_MAX) {
    const firstKey = bridgedDescriptions.keys().next().value;
    if (firstKey) bridgedDescriptions.delete(firstKey);
  }
  bridgedDescriptions.set(toolCallId, description);
}

export interface ExtractedImage {
  base64: string;
  mediaType: string;
  source: string;
}

export function extractBase64Images(output: unknown): ExtractedImage[] {
  const images: ExtractedImage[] = [];
  const str = typeof output === "string" ? output : JSON.stringify(output ?? "");

  // Data URIs
  const dataUriRegex = /data:(image\/[a-z+]+);base64,([A-Za-z0-9+/=]{100,})/g;
  let match: RegExpExecArray | null;
  while ((match = dataUriRegex.exec(str)) !== null) {
    images.push({ base64: match[2], mediaType: match[1], source: "data-uri" });
  }

  // Raw base64 in object fields
  if (images.length === 0 && typeof output === "object" && output !== null) {
    walkObject(output, (key, value) => {
      if (typeof value === "string" && value.length > 500 && isLikelyBase64Image(value)) {
        images.push({ base64: value, mediaType: guessMediaType(value), source: key });
      }
    });
  }

  return images;
}

function walkObject(obj: unknown, visitor: (key: string, value: unknown) => void, prefix = ""): void {
  if (obj === null || obj === undefined || typeof obj !== "object") return;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    visitor(path, value);
    if (typeof value === "object" && value !== null) walkObject(value, visitor, path);
  }
}

export function isLikelyBase64Image(str: string): boolean {
  if (str.startsWith("iVBORw0KGgo")) return true; // PNG
  if (str.startsWith("/9j/")) return true; // JPEG
  if (str.startsWith("UklGR")) return true; // WebP
  if (str.startsWith("R0lGODlh") || str.startsWith("R0lGODdh")) return true; // GIF
  return /^[A-Za-z0-9+/]{500,}={0,2}$/.test(str.slice(0, 600));
}

export function guessMediaType(base64: string): string {
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("UklGR")) return "image/webp";
  if (base64.startsWith("R0lGODlh") || base64.startsWith("R0lGODdh")) return "image/gif";
  return "image/png";
}

/**
 * Walk an arbitrary message tree and replace any oversized base64 string
 * leaves (typically Playwright screenshot payloads) with a stable placeholder.
 * Used by the orchestrator to scrub `response.messages` BEFORE persisting,
 * so 1.5MB image bytes don't end up baked into the conversation history
 * (which would overflow the next turn's context window).
 */
export function scrubImagePayloadsInMessages<T>(messages: T[]): T[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  return messages.map((m) => {
    const stripped = stripBase64FromOutput(m);
    injectVisionDescriptions(stripped);
    capOversizedToolOutputs(stripped);
    return stripped as T;
  });
}

/**
 * Truncate any tool-result whose serialized output exceeds TOOL_OUTPUT_MAX_BYTES.
 *
 * Runs AFTER vision description injection so a bridged screenshot keeps its
 * description (the description text is small; only raw byte payloads get hit).
 * Keeps head + tail so common patterns survive — top of a directory listing,
 * tail of a stack trace, both ends of a diff. Adds a marker explaining how to
 * retrieve more so the model can follow up with a targeted bash/read call
 * instead of asking for the whole thing again.
 */
function capOversizedToolOutputs(msg: unknown): void {
  if (!msg || typeof msg !== "object") return;
  const m = msg as { role?: unknown; content?: unknown };
  if (m.role !== "tool" || !Array.isArray(m.content)) return;

  for (const part of m.content as Array<Record<string, unknown>>) {
    if (!part || typeof part !== "object" || part.type !== "tool-result") continue;
    if (part._sizeCapped === true) continue;

    const out = part.output;
    // Shape A: AI SDK v5 content envelope { type: "content", value: [...] }
    if (
      out &&
      typeof out === "object" &&
      (out as Record<string, unknown>).type === "content" &&
      Array.isArray((out as Record<string, unknown>).value)
    ) {
      const value = (out as { value: Array<Record<string, unknown>> }).value;
      for (const v of value) {
        if (v && typeof v === "object" && v.type === "text" && typeof v.text === "string") {
          v.text = capString(v.text, String(part.toolName ?? "tool"));
        }
      }
      part._sizeCapped = true;
      continue;
    }

    // Shape B: { type: "text", value: "..." } (some MCP shims)
    if (
      out &&
      typeof out === "object" &&
      (out as Record<string, unknown>).type === "text" &&
      typeof (out as Record<string, unknown>).value === "string"
    ) {
      (out as Record<string, unknown>).value = capString(
        (out as { value: string }).value,
        String(part.toolName ?? "tool"),
      );
      part._sizeCapped = true;
      continue;
    }

    // Shape C: plain string output
    if (typeof out === "string") {
      (part as Record<string, unknown>).output = capString(out, String(part.toolName ?? "tool"));
      part._sizeCapped = true;
      continue;
    }

    // Shape D: arbitrary object — measure JSON size, replace whole thing if too big.
    if (out && typeof out === "object") {
      let serialized: string;
      try {
        serialized = JSON.stringify(out);
      } catch (err) {
        logger.debug("mcp", "[image-payloads] serialize tool output failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (Buffer.byteLength(serialized, "utf8") > TOOL_OUTPUT_MAX_BYTES) {
        (part as Record<string, unknown>).output = capString(serialized, String(part.toolName ?? "tool"));
        part._sizeCapped = true;
      }
    }
  }
}

function capString(text: string, toolName: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= TOOL_OUTPUT_MAX_BYTES) return text;

  const head = Buffer.from(text, "utf8").subarray(0, TOOL_OUTPUT_HEAD_BYTES).toString("utf8");
  const tail = Buffer.from(text, "utf8")
    .subarray(bytes - TOOL_OUTPUT_TAIL_BYTES)
    .toString("utf8");
  const omitted = bytes - TOOL_OUTPUT_HEAD_BYTES - TOOL_OUTPUT_TAIL_BYTES;
  const marker =
    `\n\n[... ${omitted.toLocaleString()} bytes truncated by muonroi-cli ` +
    `(${toolName} output ${bytes.toLocaleString()}B > cap ${TOOL_OUTPUT_MAX_BYTES.toLocaleString()}B). ` +
    `Re-run with narrower scope or use bash head/tail/sed -n to retrieve specific ranges.]\n\n`;
  return `${head}${marker}${tail}`;
}

/**
 * For any tool-result part in this message whose toolCallId we bridged,
 * append the vision description as a text part. Without this, the AI SDK's
 * persisted message only carries the placeholder "[image data removed]" — the
 * primary model loses ALL visual context on subsequent turns and starts
 * calling ask_vision_proxy in confusion.
 *
 * Tolerant of unknown shapes; bails silently if the message isn't a tool message.
 */
function injectVisionDescriptions(msg: unknown): void {
  if (!msg || typeof msg !== "object") return;
  const m = msg as { role?: unknown; content?: unknown };
  if (m.role !== "tool" || !Array.isArray(m.content)) return;

  for (const part of m.content as Array<Record<string, unknown>>) {
    if (!part || typeof part !== "object") continue;
    if (part.type !== "tool-result") continue;
    const callId = typeof part.toolCallId === "string" ? part.toolCallId : undefined;
    if (!callId) continue;
    const description = bridgedDescriptions.get(callId);
    if (!description) continue;

    // Already injected (idempotent — scrub may run twice in retry paths).
    if (part._visionInjected === true) continue;

    const out = part.output;
    // AI SDK v5 shape: output: { type: "content", value: [{type:"text"|"image"...}] }
    if (
      out &&
      typeof out === "object" &&
      (out as Record<string, unknown>).type === "content" &&
      Array.isArray((out as Record<string, unknown>).value)
    ) {
      const value = (out as { value: Array<Record<string, unknown>> }).value;
      value.push({ type: "text", text: `\n${description}\n` });
    } else if (typeof out === "string") {
      (part as Record<string, unknown>).output = `${out}\n\n${description}`;
    } else if (out && typeof out === "object") {
      (out as Record<string, unknown>)._visionDescription = description;
    } else {
      (part as Record<string, unknown>).output = description;
    }
    part._visionInjected = true;
  }
}

export function stripBase64FromOutput(output: unknown): unknown {
  if (typeof output === "string") {
    let cleaned = output.replace(
      /data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{100,}/g,
      "[image data removed — see vision description below]",
    );
    cleaned = cleaned.replace(
      /(?:^|")\s*[A-Za-z0-9+/]{500,}={0,2}\s*(?:"|$)/g,
      '"[image data removed — see vision description below]"',
    );
    return cleaned;
  }
  if (typeof output === "object" && output !== null) {
    const clone = JSON.parse(JSON.stringify(output));
    walkAndStrip(clone);
    return clone;
  }
  return output;
}

function walkAndStrip(obj: Record<string, unknown>): void {
  // Thinking/signatures and provider metadata are opaque replay state, not
  // screenshot bytes (session d78d41cab2b8, error event 53830).
  if (obj.type === "reasoning") return;
  for (const [key, value] of Object.entries(obj)) {
    if (key === "providerOptions" || key === "providerMetadata") continue;
    if (typeof value === "string" && value.length > 500 && isLikelyBase64Image(value)) {
      obj[key] = "[image data removed — see vision description below]";
    } else if (typeof value === "object" && value !== null) {
      walkAndStrip(value as Record<string, unknown>);
    }
  }
}
