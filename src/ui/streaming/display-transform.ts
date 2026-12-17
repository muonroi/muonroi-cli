import { delegationNotificationForDisplay } from "../utils/delegation-display.js";
import {
  hideLegacyCompletionReceipts,
  sanitizeContent,
  stripInvisibleChars,
  stripStrayModelMacros,
} from "../utils/text.js";

/**
 * The live stream shows exactly what the saved assistant message will show
 * (sanitize at save time + the projections MessageView applies), so nothing
 * changes on screen when the stream is saved.
 */
export function streamDisplayText(raw: string): string {
  let text = sanitizeContent(raw);
  text = delegationNotificationForDisplay(text);
  text = hideLegacyCompletionReceipts(text);
  text = stripStrayModelMacros(text);
  return stripInvisibleChars(text);
}

/** A reply that opens as JSON is rendered by StructuredResponseView once final, not line by line. */
export function isStructuredStream(text: string): boolean {
  return text.trimStart().startsWith("{");
}
