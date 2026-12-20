/**
 * The info cards runLoopDriver shows: workspace discovery, gather complete,
 * research summary, assumptions recorded, ready to sprint. Pure builders.
 */
import type { CouncilInfoCard } from "../types/index.js";
import type { DiscoveryResult } from "./discover.js";
import type { RepoAudit } from "./repo-audit.js";
import type { ProductSpec } from "./types.js";

export function buildWorkspaceDiscoveryCard(
  d: DiscoveryResult,
  a: RepoAudit,
  priorRunCount: number,
): CouncilInfoCard | null {
  const sections: CouncilInfoCard["sections"] = [];

  if (!d.hasProject) {
    sections.push({ heading: "Project", body: "Greenfield — no existing project manifest detected." });
  } else if (d.prefilled.size === 0) {
    sections.push({ heading: "Project", body: "Existing project detected; no dimensions auto-filled." });
  } else {
    const lines = d.evidence.map((ev) => `- ${ev.dim} ← ${ev.value} (from ${ev.source})`);
    sections.push({ heading: "Auto-filled dimensions", body: lines.join("\n") });
    sections.push({
      heading: "Coverage",
      body: `Skipping ${d.prefilled.size} clarification question${d.prefilled.size === 1 ? "" : "s"}.`,
    });
  }

  if (a.hasProject) {
    const bits: string[] = [`mode=${a.mode}`];
    if (a.packageMeta?.name) bits.push(`pkg ${a.packageMeta.name}`);
    bits.push(`src=${a.srcFileCount}`);
    bits.push(`tests=${a.testFileCount}`);
    if (a.testFramework) bits.push(`runner=${a.testFramework}`);
    if (a.hasDocs) bits.push("docs ✓");
    sections.push({ heading: "Repo audit", body: bits.join(" · ") });
  }

  if (priorRunCount > 0) {
    sections.push({
      heading: "Prior context",
      body: `Loaded decisions from ${priorRunCount} earlier run${priorRunCount === 1 ? "" : "s"} on this workspace.`,
    });
  }

  if (sections.length === 0) return null;
  return { title: "Workspace Discovery", sections };
}

export function buildGatherCompleteCard(fieldCount: number, unresolvedCount: number): CouncilInfoCard {
  return {
    title: "Project Context Captured",
    sections: [
      { heading: "Fields", body: `${fieldCount} dimension${fieldCount === 1 ? "" : "s"} captured.` },
      {
        heading: "Resolution",
        body:
          unresolvedCount === 0
            ? "All seed dimensions resolved."
            : `${unresolvedCount} dimension${unresolvedCount === 1 ? "" : "s"} still unresolved.`,
      },
    ],
  };
}

export function buildResearchSummaryCard(summaryText: string, findings?: string): CouncilInfoCard {
  const sections: CouncilInfoCard["sections"] = [{ heading: "Summary", body: summaryText }];
  if (findings?.trim()) {
    sections.push({ heading: "Findings", body: findings.trim() });
  }
  return { title: "Research Summary", sections };
}

export function buildAssumptionsCard(count: number, ledgerSummary: string): CouncilInfoCard {
  return {
    title: "Assumptions Recorded",
    sections: [
      { heading: "From research debate", body: `${count} assumption${count === 1 ? "" : "s"} extracted.` },
      { heading: "Ledger", body: ledgerSummary },
    ],
  };
}

export function buildReadyToSprintCard(productSpec: ProductSpec): CouncilInfoCard {
  const mvp = (productSpec.mvp ?? []).map((m) => `- ${m}`).join("\n") || "- (none)";
  return {
    title: "Ready to Sprint",
    sections: [
      { heading: "Persona", body: productSpec.persona || "(unspecified)" },
      { heading: "MVP", body: mvp },
      {
        heading: "Estimate",
        body: `Sprints: ${productSpec.sprintEstimate ?? "?"}  ·  Cost: $${productSpec.costEstimate ?? "?"}`,
      },
    ],
  };
}
