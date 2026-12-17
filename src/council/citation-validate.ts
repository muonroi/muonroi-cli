/**
 * src/council/citation-validate.ts
 *
 * S1c / R29 — validate the citations a grounding-verify pass emits before its
 * output counts toward council evidence density / tagged claims or is fed to
 * the round evaluation and synthesis. Since F5 the pass runs on a cheaper
 * capable model; without this check a fabricated `[CONFIRMED via x.ts:88]`
 * raised council confidence exactly like a real one.
 *
 * Same rule as the turn-level grounding checker (src/orchestrator/grounding-check.ts:
 * a file:line is verified when the file is known and the line is within its
 * length), but backed by the filesystem instead of a tool-output corpus:
 * `findUnverifiedClaims` matches basenames only, skips any reference preceded by
 * "/" (every repo-relative path), and caps at 5 claims, so it cannot validate
 * `src/council/debate.ts:2734` against the repo. The `UnverifiedClaim` shape is
 * reused for the dropped list.
 *
 * Accepted citation shapes (fix round 1, I2 — 87% of stored council tags are
 * tool-prefixed because prompts.ts mandates `<tool>:<evidence>`):
 *   read_file:src/a.ts:366-393 · src/a.ts:10 · src/a.ts:10:3 · src/a.ts#L10 ·
 *   `src/a.ts`:10 · src/a.ts line 10 · src/a.ts, lines 3-9 ·
 *   src/a.ts:10 (read_file) · an absolute path inside the cwd · a bare basename
 *   or partial path (`a.ts:10`) when exactly ONE file under the cwd matches.
 *
 * URL citations (I3) cannot be checked offline and the verifier's tool traces
 * carry no fetched URLs (ToolResult has no web evidence, src/types/index.ts),
 * so a row whose only citations are URLs is kept as "unchecked web evidence":
 * fed to the judge clearly labelled, never counted toward density.
 *
 * Offline and bounded: no network, paths must stay inside the cwd, at most
 * MAX_CHECKED_CITATIONS file citations are checked, files larger than
 * MAX_FILE_BYTES are not read, and the basename search indexes at most
 * MAX_INDEX_ENTRIES files (skipping hidden dirs, node_modules, dist, build).
 */

import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { UnverifiedClaim } from "../orchestrator/grounding-check.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import type { CouncilGroundingVerifyTrace } from "./types.js";

/** File citations checked per grounding-verify output; the rest are dropped unchecked. */
export const MAX_CHECKED_CITATIONS = 20;
/** Files above this size are not read to count lines (citation dropped). */
const MAX_FILE_BYTES = 2_000_000;
/** Files indexed for a basename / partial-path lookup; a truncated index never resolves. */
const MAX_INDEX_ENTRIES = 20_000;
const MAX_INDEX_DEPTH = 12;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", "out", "target", "bin", "obj"]);

const TAG_RE = /\[(CONFIRMED|REFUTED) via ([^\]]+)\]/g;
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// path, then an optional line: " line 12", " lines 12-20", ":12", ":12-20", ":12:5", "#L12", "#L12-L20".
// Groups: 1 path · 2/3 " line N[-M]" · 4/5 ":N[-M]" (":N:col" has no end line) · 6/7 "#LN[-LM]".
const TARGET_RE =
  /^(.+?)(?:\s+(?:lines?|L)\s*(\d+)(?:\s*[-–]\s*(\d+))?|:(\d+)(?:\s*[-–]\s*(\d+)|:\d+)?|#L(\d+)(?:-L?(\d+))?)?$/i;
// Fix round 2, N1 — a trailing "(line N)", "(lines N-M)", "(L N)", "(L N-M)",
// "(:N)" or "(:N-M)" IS the line spec: it is rewritten to ":N[-M]" and
// range-checked, never stripped (stripping let a fabricated line pass on file
// existence alone). Only a digit-free note like "(read_file)" is stripped.
const PAREN_LINE_SPEC_RE =
  /\s*\(\s*(?:(?:lines?|L)\s*(\d+)(?:\s*[-–]\s*L?\s*(\d+))?|:\s*(\d+)(?:\s*[-–]\s*(\d+))?)\s*\)\s*$/i;
// A target that already ends in a line spec: ":N", ":N-M", ":N:C", "#LN[-LM]" or " line(s) N[-M]".
const HAS_LINE_SPEC_RE = /(?::\d+(?:\s*[-–]\s*\d+|:\d+)?|#L\d+(?:-L?\d+)?|\s+(?:lines?|L)\s*\d+(?:\s*[-–]\s*\d+)?)$/i;
// A leading tool name: `read_file:`, `grep:`, `web_fetch:`. Not a drive letter, not a URL scheme.
const TOOL_PREFIX_RE = /^([A-Za-z_][\w-]*):(?!\/\/)(.+)$/;

export interface DroppedCitation extends UnverifiedClaim {
  /** The citation target as written inside the tag, e.g. "read_file:src/a.ts:12". */
  citation: string;
  reason: string;
}

export interface CitationValidation {
  /** Density input: lines without CONFIRMED/REFUTED tags plus the file-verified rows. */
  text: string;
  /** Rows whose file citations all resolved — counted, and fed to eval + synthesis. */
  verifiedRows: string[];
  /** Rows citing only URLs — fed labelled "unchecked", never counted toward density. */
  webRows: string[];
  dropped: DroppedCitation[];
}

/**
 * Reduce a raw citation to `<path>[<line spec>]` or a URL: drop backticks and
 * quotes, trailing parenthetical notes ("(read_file)") and leading tool prefixes.
 */
export function normalizeCitationTarget(raw: string): string {
  let t = raw.replace(/`/g, "").trim();
  for (;;) {
    let next = t;
    // One unmatched trailing ")" ("src/a.ts:10)") is prose punctuation, not part of the path.
    if (next.endsWith(")") && (next.match(/\(/g)?.length ?? 0) < (next.match(/\)/g)?.length ?? 0)) {
      next = next.slice(0, -1).trimEnd();
    }
    const spec = PAREN_LINE_SPEC_RE.exec(next);
    if (spec) {
      const start = spec[1] ?? spec[3];
      const end = spec[2] ?? spec[4];
      const head = next.slice(0, spec.index);
      const rewritten = `:${start}${end ? `-${end}` : ""}`;
      if (HAS_LINE_SPEC_RE.test(head)) {
        // The target already carries a line spec. A second one must never be appended
        // (`file:10 (line 999999)` -> `file:10:999999` was read as a column and passed).
        // Identical spec: the parenthetical is redundant, drop it. Disagreeing specs:
        // leave the parenthetical in place so the target no longer resolves and the
        // citation is dropped.
        if (head.endsWith(rewritten)) next = head;
      } else {
        next = `${head}${rewritten}`;
      }
    } else {
      next = next.replace(/\s*\([^()\d]*\)\s*$/, "");
    }
    if (/^\(.*\)$/.test(next)) next = next.slice(1, -1);
    next = next.replace(/^[<'"]+|[>'",.;]+$/g, "").trim();
    if (next === t) break;
    t = next;
  }
  for (;;) {
    const m = TOOL_PREFIX_RE.exec(t);
    if (!m) break;
    const rest = m[2]!.trim();
    if (/^\d/.test(rest)) break; // "Dockerfile:2" — a line number, not a tool prefix
    if (m[1]!.length === 1 && /^[\\/]/.test(rest)) break; // "C:\…" — a Windows drive
    t = rest;
  }
  return t;
}

/**
 * Validate every `[CONFIRMED via …]` / `[REFUTED via …]` tag in `output`
 * against files under `cwd`. A line with any unresolvable file citation is
 * dropped whole (one row = one claim); lines without such tags pass through.
 */
export function validateGroundingCitations(output: string, cwd: string): CitationValidation {
  const root = resolve(cwd);
  const lineCounts = new Map<string, number | string>(); // abs path → line count, or failure reason
  let fileIndex: { files: string[]; truncated: boolean } | undefined;
  let checked = 0;
  const dropped: DroppedCitation[] = [];
  const verifiedRows: string[] = [];
  const webRows: string[] = [];
  const kept: string[] = [];

  const countLines = (abs: string): number | string => {
    const cached = lineCounts.get(abs);
    if (cached !== undefined) return cached;
    let result: number | string;
    try {
      const st = statSync(abs);
      if (!st.isFile()) result = "not a file";
      else if (st.size > MAX_FILE_BYTES) result = `file larger than ${MAX_FILE_BYTES} bytes, not read`;
      else {
        const content = readFileSync(abs, "utf8");
        const lines = content.split("\n");
        result = content.endsWith("\n") ? lines.length - 1 : lines.length;
      }
    } catch (err) {
      // Missing file is the expected fabricated-citation case — the reason is
      // recorded on the dropped entry and logged by the caller with the count.
      const message = describeError(err).message;
      logger.debug("orchestrator", "[council] grounding-verify citation file unreadable", {
        path: abs,
        error: message,
      });
      result = `file not found (${message.slice(0, 80)})`;
    }
    lineCounts.set(abs, result);
    return result;
  };

  /** Repo-relative forward-slash paths under the cwd, built once per validation. */
  const indexFiles = (): { files: string[]; truncated: boolean } => {
    if (fileIndex) return fileIndex;
    const files: string[] = [];
    let truncated = false;
    const walk = (dir: string, rel: string, depth: number) => {
      if (truncated || depth > MAX_INDEX_DEPTH) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        // An unreadable directory only narrows the search; logged for diagnosis.
        logger.debug("orchestrator", "[council] grounding-verify index: directory unreadable", {
          dir,
          error: describeError(err).message,
        });
        return;
      }
      for (const e of entries) {
        if (files.length >= MAX_INDEX_ENTRIES) {
          truncated = true;
          return;
        }
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
          walk(join(dir, e.name), childRel, depth + 1);
        } else if (e.isFile()) {
          files.push(childRel);
        }
      }
    };
    walk(root, "", 0);
    fileIndex = { files, truncated };
    return fileIndex;
  };

  /** Resolve a relative path that does not exist at the cwd by a unique suffix match. */
  const resolveBySuffix = (pathPart: string): { abs?: string; reason?: string } => {
    const wanted = pathPart.replace(/\\/g, "/").replace(/^\.\//, "");
    const { files, truncated } = indexFiles();
    if (truncated)
      return { reason: `file not found at the cwd and the search was bounded (${MAX_INDEX_ENTRIES} files)` };
    const hits = files.filter((f) => f === wanted || f.endsWith(`/${wanted}`));
    if (hits.length === 1) return { abs: resolve(root, hits[0]!) };
    if (hits.length === 0) return { reason: "file not found under the council cwd" };
    return { reason: `ambiguous: ${hits.length} files under the cwd match ${wanted}` };
  };

  const checkFile = (target: string): string | null => {
    const m = TARGET_RE.exec(target);
    const pathPart = m?.[1]?.trim() ?? "";
    if (!pathPart) return "no file path";
    const lineRaw = m?.[2] ?? m?.[4] ?? m?.[6];
    const endRaw = m?.[3] ?? m?.[5] ?? m?.[7];
    let abs = resolve(root, pathPart);
    const rel = relative(root, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "path is outside the council cwd";
    let total = countLines(abs);
    if (typeof total === "string" && !isAbsolute(pathPart)) {
      const found = resolveBySuffix(pathPart);
      if (!found.abs) return found.reason ?? total;
      abs = found.abs;
      total = countLines(abs);
    }
    if (typeof total === "string") return total;
    if (lineRaw !== undefined) {
      const line = Number.parseInt(lineRaw, 10);
      if (!(line >= 1 && line <= total)) return `line ${line} is outside the file (${total} lines)`;
    }
    if (endRaw !== undefined) {
      // A range's end line must exist too ("10-90000" on a 300-line file is fabricated).
      const end = Number.parseInt(endRaw, 10);
      if (!(end >= 1 && end <= total)) return `line ${end} is outside the file (${total} lines)`;
    }
    return null;
  };

  for (const line of output.split("\n")) {
    const tags = [...line.matchAll(TAG_RE)];
    if (tags.length === 0) {
      kept.push(line);
      continue;
    }
    let bad = false;
    let fileOk = 0;
    let urls = 0;
    for (const tag of tags) {
      // "src/a.ts, line 10" is one citation, not two.
      const body = tag[2]!.replace(/,\s*(?=lines?\s+\d)/gi, " ");
      for (const part of body.split(/[,;]/)) {
        const raw = part.trim();
        const target = normalizeCitationTarget(raw);
        if (!target) continue;
        if (URL_RE.test(target)) {
          urls++;
          continue;
        }
        let reason: string | null;
        if (checked >= MAX_CHECKED_CITATIONS) {
          reason = `not checked: over the ${MAX_CHECKED_CITATIONS}-citation cap`;
        } else {
          checked++;
          reason = checkFile(target);
        }
        if (reason) {
          bad = true;
          dropped.push({ kind: "fileline", value: target, text: line.trim(), citation: raw, reason });
        } else {
          fileOk++;
        }
      }
    }
    if (bad) continue;
    if (fileOk > 0) {
      kept.push(line);
      verifiedRows.push(line.trim());
    } else if (urls > 0) {
      webRows.push(line.trim());
    }
  }

  return { text: kept.join("\n"), verifiedRows, webRows, dropped };
}

/** Heading for URL-only rows wherever they are shown or fed. */
export const UNCHECKED_WEB_LABEL =
  "Unchecked web evidence (URLs the verifier cited; not fetched or checked here, not counted toward evidence density):";

/**
 * The body of the "Verified evidence" section: file-checked rows, then any
 * URL-only rows under an explicit "unchecked" label. Undefined when neither.
 */
export function formatVerifiedEvidence(v: CitationValidation): string | undefined {
  const parts: string[] = [];
  if (v.verifiedRows.length > 0) parts.push(v.verifiedRows.join("\n"));
  if (v.webRows.length > 0) {
    parts.push(`${UNCHECKED_WEB_LABEL}\n${v.webRows.join("\n")}`);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** Log a validation that dropped citations (count + up to 3 examples). No-op when none dropped. */
export function logDroppedCitations(v: CitationValidation, model: string, cwd: string): void {
  if (v.dropped.length === 0) return;
  logger.warn("orchestrator", `[council] grounding-verify: dropped ${v.dropped.length} unresolvable citation(s)`, {
    model,
    cwd,
    kept: v.verifiedRows.length,
    unchecked_web: v.webRows.length,
    examples: v.dropped.slice(0, 3).map((d) => `${d.citation} — ${d.reason}`),
  });
}

/** T-obs caps: examples kept on the council trace, and the length of each. */
const TRACE_MAX_EXAMPLES = 5;
const TRACE_MAX_EXAMPLE_CHARS = 200;

/**
 * Bucket a drop reason for counting: numbers become N and an ambiguity's
 * matched path becomes <path>, so "line 400 is outside the file (40 lines)"
 * and "line 12 is outside the file (9 lines)" count as one reason.
 */
function dropReasonKey(reason: string): string {
  return reason.replace(/ match .+$/, " match <path>").replace(/\d+/g, "N");
}

/**
 * T-obs — the audit record of one grounding-verify pass for the council trace
 * (`DebateState.groundingVerify` → `CouncilMemoryRecord.groundingVerify`).
 * `v` undefined = the verifier returned no output ("empty" or "failed"): the
 * pass still ran, so it is recorded with zero counts. Units (fix round 1, M5):
 * verified / droppedCount / webCount count ROWS; dropReasons and examples are
 * per dropped CITATION (one row can drop several).
 */
export function summarizeGroundingVerify(
  v: CitationValidation | undefined,
  ranAtRound: number | "post",
  modelId: string,
  outcome: CouncilGroundingVerifyTrace["outcome"],
): CouncilGroundingVerifyTrace {
  const dropReasons: Record<string, number> = {};
  for (const d of v?.dropped ?? []) {
    const key = dropReasonKey(d.reason);
    dropReasons[key] = (dropReasons[key] ?? 0) + 1;
  }
  return {
    ranAtRound,
    modelId,
    outcome,
    verified: v?.verifiedRows.length ?? 0,
    // A dropped citation carries its whole row's text; distinct rows = rows dropped.
    droppedCount: new Set((v?.dropped ?? []).map((d) => d.text)).size,
    webCount: v?.webRows.length ?? 0,
    dropReasons,
    examples: (v?.dropped ?? [])
      .slice(0, TRACE_MAX_EXAMPLES)
      .map((d) => `${d.citation} — ${d.reason}`.slice(0, TRACE_MAX_EXAMPLE_CHARS)),
  };
}
