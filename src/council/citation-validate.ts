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
 * Offline and bounded: no network (a URL citation cannot be checked here and
 * is dropped), paths resolve relative to the council cwd and must stay inside
 * it, at most MAX_CHECKED_CITATIONS citations are checked, and files larger
 * than MAX_FILE_BYTES are not read.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { UnverifiedClaim } from "../orchestrator/grounding-check.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";

/** Citations checked per grounding-verify output; the rest are dropped unchecked. */
export const MAX_CHECKED_CITATIONS = 20;
/** Files above this size are not read to count lines (citation dropped). */
const MAX_FILE_BYTES = 2_000_000;

const TAG_RE = /\[(CONFIRMED|REFUTED) via ([^\]]+)\]/g;
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// path, then an optional line: ":12", ":12-20", ":12:5", "#L12", "#L12-L20".
const TARGET_RE = /^(.+?)(?::(\d+)(?:[-–:]\d+)?|#L(\d+)(?:-L?\d+)?)?$/;

export interface DroppedCitation extends UnverifiedClaim {
  /** The citation target as written inside the tag, e.g. "src/a.ts:12". */
  citation: string;
  reason: string;
}

export interface CitationValidation {
  /** The output with every line carrying an unresolvable citation removed. */
  text: string;
  /** Lines whose CONFIRMED/REFUTED citations all resolved — the rows fed to eval + synthesis. */
  verifiedRows: string[];
  dropped: DroppedCitation[];
}

function stripWrapping(raw: string): string {
  return raw.trim().replace(/^[`'"<(]+|[`'">),.;]+$/g, "");
}

/**
 * Validate every `[CONFIRMED via …]` / `[REFUTED via …]` tag in `output`
 * against files under `cwd`. A line with any unresolvable citation is dropped
 * whole (one row = one claim); lines without such tags pass through.
 */
export function validateGroundingCitations(output: string, cwd: string): CitationValidation {
  const root = resolve(cwd);
  const lineCounts = new Map<string, number | string>(); // abs path → line count, or failure reason
  let checked = 0;
  const dropped: DroppedCitation[] = [];
  const verifiedRows: string[] = [];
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

  const checkTarget = (target: string): string | null => {
    if (URL_RE.test(target)) return "URL citation cannot be checked offline";
    const m = TARGET_RE.exec(target);
    const pathPart = m?.[1]?.trim() ?? "";
    if (!pathPart) return "no file path";
    const lineRaw = m?.[2] ?? m?.[3];
    const abs = resolve(root, pathPart);
    const rel = relative(root, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "path is outside the council cwd";
    const total = countLines(abs);
    if (typeof total === "string") return total;
    if (lineRaw !== undefined) {
      const line = Number.parseInt(lineRaw, 10);
      if (!(line >= 1 && line <= total)) return `line ${line} is outside the file (${total} lines)`;
    }
    return null;
  };

  for (const line of output.split("\n")) {
    const tags = [...line.matchAll(TAG_RE)];
    if (tags.length === 0) {
      kept.push(line);
      continue;
    }
    let lineOk = true;
    for (const tag of tags) {
      for (const part of tag[2]!.split(/[,;]/)) {
        const target = stripWrapping(part);
        if (!target) continue;
        let reason: string | null;
        if (checked >= MAX_CHECKED_CITATIONS) {
          reason = `not checked: over the ${MAX_CHECKED_CITATIONS}-citation cap`;
        } else {
          checked++;
          reason = checkTarget(target);
        }
        if (reason) {
          lineOk = false;
          dropped.push({ kind: "fileline", value: target, text: line.trim(), citation: target, reason });
        }
      }
    }
    if (lineOk) {
      kept.push(line);
      verifiedRows.push(line.trim());
    }
  }

  return { text: kept.join("\n"), verifiedRows, dropped };
}

/** Log a validation that dropped citations (count + up to 3 examples). No-op when none dropped. */
export function logDroppedCitations(v: CitationValidation, model: string, cwd: string): void {
  if (v.dropped.length === 0) return;
  logger.warn("orchestrator", `[council] grounding-verify: dropped ${v.dropped.length} unresolvable citation(s)`, {
    model,
    cwd,
    kept: v.verifiedRows.length,
    examples: v.dropped.slice(0, 3).map((d) => `${d.citation} — ${d.reason}`),
  });
}
