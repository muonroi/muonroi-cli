// DeepSeek native tool-call markup (DSML) stripping (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md). A leaf module so the
// tool-engine phase modules can use it without importing message-processor.ts,
// which re-exports it unchanged. Moved verbatim from message-processor.ts.

export function stripDsmlMarkup(text: string): string {
  if (!text) return "";
  // Strip entire <｜｜DSML｜｜tool_calls>...</｜｜DSML｜｜tool_calls> block including content
  let cleaned = text.replace(/<[^>]*｜｜DSML｜｜tool_calls[^>]*>[\s\S]*?<\/?[^>]*｜｜DSML｜｜tool_calls[^>]*>/gi, "");
  // Also strip any individual invoke/parameter tags with U+FF5C bars
  cleaned = cleaned.replace(/<[^>]*｜｜DSML｜｜[^>]*>/gi, "");
  return cleaned.trim();
}
