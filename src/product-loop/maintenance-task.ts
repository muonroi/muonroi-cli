/**
 * Heuristic kind detection from the user's idea text. Avoids hardcoding "bug"
 * for everything — keyword-anchored, falls back to "feature" because most
 * "/ideal foo" prompts are additive, not bug fixes.
 */
export function detectMaintenanceKind(idea: string): "bug" | "feature" | "refactor" | "chore" | "docs" {
  const lower = idea.toLowerCase();
  if (/\b(fix|bug|broken|crash|error|fail|regression|hotfix|patch)\b/.test(lower)) return "bug";
  if (/\b(refactor|cleanup|reorganize|rename|split|extract|consolidat)/.test(lower)) return "refactor";
  if (/\b(docs?|documentation|readme|comment|jsdoc|tsdoc)\b/.test(lower)) return "docs";
  if (/\b(chore|cleanup|upgrade|bump|deps?|dependency|dependencies|lint|format)\b/.test(lower)) return "chore";
  return "feature";
}

/**
 * Build default acceptance criteria for Mode C tasks. Lifts heuristics from the
 * idea so the judge has something to evaluate against beyond "verify passes".
 */
export function buildDefaultAcceptanceCriteria(idea: string): string[] {
  const criteria: string[] = ["Existing verify recipe passes after edits"];
  const lower = idea.toLowerCase();
  if (/\b(test|spec|coverage)\b/.test(lower)) {
    criteria.push("New behavior is covered by at least one test");
  }
  if (/\b(no regression|don'?t break|without break|breaking|preserve|backward)/.test(lower)) {
    criteria.push("No regression in existing test suite");
  }
  if (/\b(error|exception|null|undefined|crash)\b/.test(lower)) {
    criteria.push("Error path is handled explicitly (no silent swallowing)");
  }
  return criteria;
}

/** The Mode C task record for `idea`, before codebase intel fills in its file lists. */
export function buildMaintenanceTask(idea: string, taskId: string, nowIso: string) {
  return {
    id: taskId,
    kind: detectMaintenanceKind(idea),
    title: idea.split("\n")[0]!.slice(0, 120),
    description: idea,
    acceptance_criteria: buildDefaultAcceptanceCriteria(idea),
    candidateFiles: [] as string[],
    impactRadius: [] as string[],
    regressionTestFiles: [] as string[],
    status: "queued" as const,
    createdAtUtc: nowIso,
    updatedAtUtc: nowIso,
  };
}
