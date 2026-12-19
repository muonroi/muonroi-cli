import { formatUnverifiedForSprintContext, readLedger } from "./assumption-ledger.js";
import { readBacklog } from "./backlog-store.js";
import { formatProjectContextForPrompt } from "./discovery-context-format.js";
import { readProjectContext } from "./discovery-persistence.js";
import { formatLayoutConvention, scanLayoutConvention } from "./layout-convention.js";
import type { SprintEnv } from "./sprint-state.js";

/** The topic the sprint's planning council debates. */
export async function buildCouncilTopic(env: SprintEnv): Promise<string> {
  const { sprintN, ctx, productSpec, history, carryOver, cwd } = env;
  const carryOverContext =
    history.length > 0
      ? `\nCarry-over from prior sprints:\n${history
          .map((h) => `- Sprint ${h.sprintN}: verify=${h.lastVerifyResult}, score=${h.scoreAfter.toFixed(2)}`)
          .join("\n")}\n`
      : "";

  const focusContext = carryOver?.focus ? `\nFOCUS for this sprint:\n${carryOver.focus}\n` : "";

  // P6: surface unverified assumptions so the sprint plan prioritizes
  // validation work over feature work when foundational claims remain
  // unchecked. Silent skip on ledger read failure (e.g. fresh greenfield
  // run before research has written the ledger).
  let assumptionContext = "";
  try {
    const ledger = await readLedger(ctx.flowDir, ctx.runId);
    const formatted = formatUnverifiedForSprintContext(ledger);
    if (formatted) assumptionContext = `\n${formatted}`;
  } catch {
    /* non-critical */
  }

  const projectCtx = await readProjectContext(ctx.flowDir, ctx.runId);
  const projectContextStr = projectCtx ? `\nProject Context:\n${formatProjectContextForPrompt(projectCtx)}` : "";

  // P6: Anchor council debate to persisted BacklogItems so scope doesn't drift.
  // Read backlog.json; if it exists, prepend active items for this sprint to
  // the councilTopic so the council debate cannot introduce out-of-scope features.
  let backlogAnchor = "";
  try {
    const backlog = await readBacklog(ctx.flowDir, ctx.runId);
    if (backlog) {
      const sprintKey = `sprint-${sprintN}`;
      // Active items: status "in_sprint" assigned to this sprint.
      let activeItems = backlog.items.filter(
        (item) => item.status === "in_sprint" && item.assigned_sprint === sprintKey,
      );
      // Fallback: first v1 item still in backlog status.
      if (activeItems.length === 0) {
        const firstV1 = backlog.items.find((item) => item.mvp_priority === "v1" && item.status === "backlog");
        if (firstV1) activeItems = [firstV1];
      }
      if (activeItems.length > 0) {
        backlogAnchor =
          `\n## Active Backlog Item\n${JSON.stringify(activeItems, null, 2)}\n\n` +
          `The debate MUST address these acceptance criteria. Do NOT introduce features outside this scope.\n`;
      }
    }
  } catch {
    // Non-critical — proceed without backlog anchor if read fails.
  }

  // F4b — the repo's OWN layout, stated with the counts as evidence.
  //
  // This sits deliberately next to `Folder structure:` below, which is the
  // structure the model INVENTED during scoping. On tcis-libraries that
  // invention put nine `.cs` files into `src/analyzers/`, a directory the
  // solution does not reference — nothing compiled, no test ran — while 50
  // projects under `src/src/` and 48 under `src/tests/` sat in plain sight. The
  // planner needs the observed evidence adjacent to the guess so it has
  // something to check the guess against.
  //
  // Report-only: an inconclusive layout or a failed scan contributes nothing
  // and never blocks planning. Cost is one bounded walk (measured 153ms on
  // tcis-libraries, 142 project files).
  let layoutContext = "";
  try {
    const convention = await scanLayoutConvention(cwd);
    if (convention) layoutContext = `\n${formatLayoutConvention(convention)}\n`;
  } catch (err) {
    console.error(
      `[sprint-runner] layout-convention scan failed for "${cwd}": ${(err as Error)?.message}`,
      (err as Error)?.stack?.split("\n").slice(0, 3),
    );
  }

  // S7 — a correction line when the scoping-synthesized spec's
  // folderStructure mismatched the repo's observed layout convention. The
  // check itself ran once, at CB-1 scoping (spec-layout-check.ts), against
  // the ProductSpec text; it is read back here rather than re-derived so this
  // never drifts from what scoping actually recorded. Best-effort: absence
  // (the common case — most runs never hit "mismatch") or a read failure
  // contributes nothing to the planner's context.
  let specLayoutCorrection = "";
  try {
    const { readSpecLayoutCheck } = await import("../flow/run-artifacts.js");
    const { formatSpecLayoutCorrection } = await import("./spec-layout-check.js");
    const specLayoutResult = await readSpecLayoutCheck(ctx.flowDir, ctx.runId);
    const correction = specLayoutResult ? formatSpecLayoutCorrection(specLayoutResult) : null;
    if (correction) specLayoutCorrection = `\n${correction}\n`;
  } catch (err) {
    console.error(
      `[sprint-runner] spec-layout-check read failed for run "${ctx.runId}": ${(err as Error)?.message}`,
      (err as Error)?.stack?.split("\n").slice(0, 3),
    );
  }

  const councilTopic =
    `Plan sprint ${sprintN} for product: ${productSpec.idea}\n\n` +
    `Persona: ${productSpec.persona}\n` +
    `MVP features: ${productSpec.mvp.join(", ")}\n` +
    `Architecture: ${productSpec.architecture}\n` +
    `IO contract: ${productSpec.ioContract}\n` +
    `Folder structure: ${productSpec.folderStructure}\n` +
    layoutContext +
    specLayoutCorrection +
    `${carryOverContext}${focusContext}${assumptionContext}${projectContextStr}${backlogAnchor}\n` +
    `Goal: produce concrete edits and verifications that move the criteria toward "met".`;

  return councilTopic;
}
