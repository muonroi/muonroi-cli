import { minimalReasoningProviderOptions } from "../providers/capabilities.js";
import { resolveModelRuntime, resolveTemperatureParam, shouldDropParam } from "../providers/runtime.js";

const TITLE_SYSTEM_PROMPT = `You are a session-naming assistant. Given the first message a user sent to an AI coding assistant, produce a short session title.

Rules:
- 5-7 words that capture the essence of the request (the goal, not the phrasing).
- Same language as the user's message (English request → English title, Vietnamese → Vietnamese, etc.).
- Title Case for languages that use it; natural casing otherwise.
- No surrounding quotes, no trailing punctuation, no emoji, no markdown.
- Output ONLY the title text — nothing else.`;

/** Deterministic fallback title: truncated first user message, or "" when the
 *  message is empty or a JSON-ish payload (so the caller leaves title = NULL
 *  and the picker renders a clean "(untitled)" instead of a literal "{}"). */
export function fallbackTitle(userMessage: string): string {
  const trimmed = userMessage.trim();
  if (!trimmed) return "";
  // JSON object/array payloads (programmatic first messages) make useless titles.
  if (/^[{[]/.test(trimmed) && /[}\]]$/.test(trimmed)) return "";
  return trimmed.slice(0, 60).trim();
}

/** Strip quotes/backticks, collapse whitespace, drop trailing punctuation, cap at ~60 chars. */
function sanitizeTitle(raw: string): string {
  let t = raw.trim().split("\n")[0]?.trim() ?? "";
  t = t.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "");
  t = t
    .replace(/\s+/g, " ")
    .replace(/[.,:;!?…]+$/g, "")
    .trim();
  if (t.length > 60) t = t.slice(0, 60).trim();
  return t;
}

/**
 * Generate a session title with a single lightweight LLM call on the current
 * session model. Falls back to a truncated first-message title on any failure.
 */
export async function genTitle(
  userMessage: string,
  modelId: string,
  /** Prompt-cache affinity id (resolveModelRuntime `cacheSessionId`); metering unchanged. */
  cacheSessionId?: string,
): Promise<{ title: string; modelId: string; usage?: { totalTokens?: number } }> {
  try {
    const { generateTextStreamed } = await import("../providers/streamed-generate.js");
    const runtime = resolveModelRuntime(modelId, { stage: "title", cacheSessionId });
    const snippet = userMessage.length > 1500 ? `${userMessage.slice(0, 1500)}…` : userMessage;

    // A title is a ≤60-char fixed shape — reasoning on it is pure waste. On
    // glm-4.7 (z.ai's coding endpoint force-thinks) one title burned 1357 output
    // tokens against this call's own `maxOutputTokens: 64`.
    const titleProviderOptions = minimalReasoningProviderOptions(runtime);

    // Stream + collect (NOT generateText): codex/oauth 400s non-stream requests.
    const { text, usage } = await generateTextStreamed({
      model: runtime.model,
      system: TITLE_SYSTEM_PROMPT,
      prompt: `User's first message:\n\n${snippet}\n\nTitle:`,
      ...resolveTemperatureParam(runtime, 0.3),
      // `shouldDropParam` — NOT the raw catalog flag. It already mirrors
      // `supportsMaxOutputTokens`, and additionally honours the OAuth registry's
      // `unsupportedParams`, which the flag alone cannot see. Gating on the flag
      // meant a title call still sent `maxOutputTokens` to a codex/OAuth endpoint
      // that rejects it — a 400 swallowed by the catch below into a fallback
      // title. Same bypass class as the council max_output_tokens 400.
      ...(shouldDropParam(runtime, "maxOutputTokens") ? {} : { maxOutputTokens: 64 }),
      ...(titleProviderOptions ? { providerOptions: titleProviderOptions } : {}),
    });

    const title = sanitizeTitle(text ?? "");
    if (title) {
      return { title, modelId, usage };
    }
    console.error(`[orchestrator/genTitle] title generation returned empty text (model=${modelId}); using fallback`);
  } catch (err) {
    console.error(
      `[orchestrator/genTitle] title generation failed (model=${modelId}): ${(err as Error)?.message}; using fallback`,
    );
  }
  return { title: fallbackTitle(userMessage), modelId };
}
