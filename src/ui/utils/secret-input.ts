/**
 * Strip terminal bracketed-paste guards (ESC[200~ / ESC[201~), all control
 * bytes, and DEL from pasted/typed text. Keeps printable characters including
 * spaces (a master password may legitimately contain them).
 */
export function stripControlBytes(raw: string): string {
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal bracketed-paste guards (ESC[200~ / ESC[201~)
      .replace(/\x1b?\[20[01]~/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control bytes + DEL from typed/pasted secrets
      .replace(/[\x00-\x1f\x7f]/g, "")
  );
}

/**
 * Sanitize text destined for a single-line secret field (provider API key).
 * stripControlBytes + removes every whitespace character — an API key never
 * contains whitespace, and terminal paste often arrives wrapped in guards or
 * with a trailing newline. Shared by the keydown and paste handlers so both
 * input routes behave identically.
 */
export function sanitizeSecretInput(raw: string): string {
  return stripControlBytes(raw).replace(/\s+/g, "");
}
