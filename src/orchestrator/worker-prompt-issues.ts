// worker-prompt-issues.ts — one job: reduce an AI SDK prompt-validation error to loggable schema
// issue codes and paths, never prompt values (worker stream, follow-up and run() failure logs).

/** Preserve SDK schema paths/codes, never prompt values, signatures or tool arguments. */
export function workerPromptSchemaIssues(
  error: unknown,
): Array<{ code: string; path: Array<string | number> }> | undefined {
  let value = error;
  let invalidPrompt = false;
  const issues: Array<{ code: string; path: Array<string | number> }> = [];
  const roots: typeof issues = [];
  let remaining = 80;
  const collect = (issue: unknown, prefix: Array<string | number> = [], root = false): void => {
    if (remaining-- <= 0 || !issue || typeof issue !== "object") return;
    const item = issue as Record<string, unknown>;
    const path = [...prefix, ...(Array.isArray(item.path) ? item.path : [])]
      .slice(0, 12)
      .filter((p: unknown) => typeof p === "string" || typeof p === "number")
      .map((p: string | number) => (typeof p === "string" ? p.slice(0, 80) : p));
    if (root && typeof item.code === "string") roots.push({ code: item.code.slice(0, 48), path });
    if (item.code === "invalid_union" && Array.isArray(item.errors)) {
      for (const branch of item.errors) if (Array.isArray(branch)) for (const nested of branch) collect(nested, path);
    } else if (typeof item.code === "string") issues.push({ code: item.code.slice(0, 48), path });
  };
  for (let depth = 0; depth < 6 && value && typeof value === "object"; depth++) {
    const item = value as Record<string, unknown>;
    invalidPrompt ||= typeof item.name === "string" && item.name.includes("InvalidPromptError");
    if (Array.isArray(item.issues)) for (const issue of item.issues) collect(issue, [], true);
    value = item.cause;
  }
  return invalidPrompt ? [...roots, ...issues.sort((a, b) => b.path.length - a.path.length)].slice(0, 8) : undefined;
}
