/**
 * src/orchestrator/subagent-compactor-keep.ts
 *
 * Decide which older tool results the in-loop compactor keeps verbatim: high-value tools and
 * content (idea 1, plan text, authoritative docs MCP) and the agent's own focus terms (C1).
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports these names for its existing importers.
 */

/**
 * C1 — hard cap on the agent's focus note as it is stored and re-rendered into
 * stubs. Bounds the prompt cost of the visibility half of the feature.
 */
export const FOCUS_NOTE_MAX_CHARS = 200;

/** Minimum length of a focus term to be usable for exact-containment protection. */
const FOCUS_TERM_MIN_CHARS = 4;

/**
 * C1 — split the agent's focus into CONCRETE terms usable for exact substring
 * protection. Deliberately NOT fuzzy: a term qualifies only when it is either
 * path-like/dotted/underscored (`src/foo.ts`, `read_file`, `a.b`) or a word of
 * at least 6 chars. Common short English words therefore never become terms, so
 * "keep the current sub-task" cannot accidentally pin every tool result.
 * Matching is plain case-insensitive `includes` — nothing is inferred.
 */
export function extractFocusTerms(focus: string | undefined | null): string[] {
  if (!focus) return [];
  const raw = focus.slice(0, FOCUS_NOTE_MAX_CHARS);
  const out = new Set<string>();
  for (const tok of raw.split(/[^A-Za-z0-9_./\\:-]+/)) {
    const t = tok.trim().replace(/^[.\-/\\:]+|[.\-/\\:]+$/g, "");
    if (t.length < FOCUS_TERM_MIN_CHARS) continue;
    const concrete = /[/\\._]/.test(t) || t.length >= 6;
    if (!concrete) continue;
    out.add(t.toLowerCase());
  }
  return [...out];
}

/** C1 — exact, case-insensitive containment of any focus term in the preview. */
export function previewMatchesFocus(preview: string, focusTerms: readonly string[]): boolean {
  if (focusTerms.length === 0 || !preview) return false;
  const hay = preview.toLowerCase();
  for (const t of focusTerms) if (hay.includes(t)) return true;
  return false;
}

/** Tools whose full outputs are high-value for anti-mù (idea 1). Keep verbatim even if older than keepLast.
 * Extended for meta self-eval: ee_query / usage_forensics / selfverify_* are the exact artifacts
 * the native contract + native-capabilities tell the agent to rely on for "task finished?" and
 * rehydrate during long meta conversations about CLI/PIL/compaction/EE. */
export const IMPORTANT_TOOL_NAMES = [
  "read_file",
  "grep",
  "lsp",
  "bash",
  "ee_query",
  "usage_forensics",
  "selfverify_start",
  "selfverify_result",
  "selfverify_status",
] as const;

/**
 * MCP tool prefixes whose results are an AUTHORITATIVE source the agent is
 * explicitly steered to fetch FIRST and ground on (the ECOSYSTEM_DOCS_NUDGE in
 * src/playbook/directives.ts). Eliding them defeats the nudge — the agent calls the
 * ecosystem docs, then compaction discards them and it goes blind on the very
 * source it was told to trust (session 584ba476c07a: mcp_muonroi-docs__setup_guide
 * + bb_recipe_list elided, ee_unavailable, 0 rehydrated → "partially blind").
 * Keep their results verbatim so the agent stays grounded across the session.
 */
export const HIGH_VALUE_MCP_PREFIXES = ["mcp_muonroi-docs__"] as const;

/**
 * Heuristic: keep full (no stub) for high-signal tool results.
 * Signals: allowlist tool + (error/todo/plan/keyfile/large output or explicit keep list).
 * Brief inline per FLOW-quick + evidence-first.
 */
export function isHighValueToolResult(
  toolName: string,
  preview: string,
  explicitKeepIds?: Set<string>,
  toolCallId?: string,
): boolean {
  if (explicitKeepIds && toolCallId && explicitKeepIds.has(toolCallId)) return true;
  const name = (toolName || "").toLowerCase();

  // Always preserve terminal response tools — this is the agent's own delivered
  // work/findings. Truncating it causes the agent to think it lost its answer.
  if (name.startsWith("respond_")) return true;
  // A short worker handoff is already the summary, not disposable tool noise.
  if (name === "delegation_read" && preview.length <= 12_000) return true;

  // Plan context bias (user-halt + "tiếp tục" resume): keep plan text verbatim so
  // compaction does not drop the APPROVED PLAN the user just approved.
  if (/APPROVED PLAN|plan v|khuyến nghị hành động|sprint plan|work plan/i.test(preview)) return true;

  // Authoritative ecosystem-docs MCP results: the agent is nudged to fetch these
  // FIRST, so eliding them strands it (session 584ba476c07a). Keep verbatim.
  if (HIGH_VALUE_MCP_PREFIXES.some((p) => name.startsWith(p))) return true;

  if ((IMPORTANT_TOOL_NAMES as readonly string[]).includes(name)) {
    const p = preview.toLowerCase();
    if (/error|fail|todo|plan|done|✔|blocked|critical/.test(p)) return true;
    if (/\.(ts|tsx|js|md|json|test|spec)\b/.test(p) || p.includes("src/") || p.includes("PLAN")) {
      // For source code/plans, only keep verbatim if it is relatively small (under 12000 chars)
      // to prevent large file reads from leaking memory/tokens indefinitely in long sessions.
      return preview.length <= 12000;
    }
    return false;
  }
  if (toolCallId && explicitKeepIds?.has(toolCallId)) return true;
  return false;
}
