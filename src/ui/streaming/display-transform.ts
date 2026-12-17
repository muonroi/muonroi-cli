import { delegationNotificationForDisplay } from "../utils/delegation-display.js";
import {
  hideLegacyCompletionReceipts,
  sanitizeContent,
  stripInvisibleChars,
  stripStrayModelMacros,
} from "../utils/text.js";

/**
 * The live stream applies the same steps as the saved assistant message
 * (sanitize at save time + the projections MessageView applies), with one
 * difference: line breaks at the end are kept. `sanitizeContent` trims them,
 * so a just-ended line or paragraph break would only appear together with the
 * next line's first character, and the view would jump one or two rows at
 * every break. Saved history still uses `sanitizeContent` unchanged.
 */
export function streamDisplayText(raw: string): string {
  let text = sanitizeContent(raw);
  text = delegationNotificationForDisplay(text);
  text = hideLegacyCompletionReceipts(text);
  text = stripStrayModelMacros(text);
  text = stripInvisibleChars(text);
  return text ? text + "\n".repeat(trailingLineBreaks(raw)) : text;
}

/** Number of `\n` in the whitespace run that ends `raw`. */
function trailingLineBreaks(raw: string): number {
  let count = 0;
  for (let i = raw.length - 1; i >= 0; i--) {
    const ch = raw[i];
    if (ch === "\n") count++;
    else if (ch !== " " && ch !== "\t" && ch !== "\r") break;
  }
  return count;
}

/** A reply that opens as JSON is rendered by StructuredResponseView once final, not line by line. */
export function isStructuredStream(text: string): boolean {
  return text.trimStart().startsWith("{");
}
