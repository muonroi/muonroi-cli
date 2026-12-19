/**
 * Role assignment for a `/ideal` run: build the inventory of models reachable in
 * this session and let role-registry pick one model per RoleSlot, with the
 * experience brain's per-role override when it has one.
 *
 * One job: map RoleSlot → { modelId, provider, tier }. Callers that already hold
 * assignments (tests, the harness) pass `opts.roleAssignments` and never get here.
 */
import type { EERouteResult } from "../ee/bridge.js";
import { routeModel as eeRouteModel } from "../ee/bridge.js";
import { getTextModelsForProvider } from "../models/registry.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import type { ProviderId } from "../providers/types.js";
import { ALL_PROVIDER_IDS } from "../providers/types.js";
import type { ModelInfo } from "../types/index.js";
import { isProviderDisabled } from "../utils/settings.js";
import { resolveRoles } from "./role-registry.js";
import type { RoleSlot } from "./types.js";

/**
 * Build the inventory of models reachable in this session (= every provider
 * that has a key on the keychain) and let role-registry assign one model per
 * RoleSlot. The resulting Map is consumed by sprint-runner → done-gate Cond #4
 * (PO ↔ Customer cross-model debate). Without this, the Map is empty and the
 * gate immediately returns "missing_roles".
 *
 * On refusal (no keys, single-provider with too few models, or PO/Customer
 * collision) we return an empty Map; done-gate's R5 short-circuit (skip Cond
 * #4 when score < 0.85) keeps early sprints unblocked, and the user-approval
 * gate (Cond #5) still runs so the loop can ship via /ship.
 */
export async function resolveRoleAssignments(
  sessionModelId: string,
): Promise<Map<RoleSlot, { modelId: string; provider: string; tier?: string }>> {
  const out = new Map<RoleSlot, { modelId: string; provider: string; tier?: string }>();
  // Role-assignment inventory scan: intentionally excludes xai for legacy
  // resolveRoles ranking. Derived from ALL_PROVIDER_IDS so future additions
  // are picked up automatically.
  const order: readonly ProviderId[] = ALL_PROVIDER_IDS.filter((p) => p !== "xai");
  const inventory: ModelInfo[] = [];
  for (const p of order) {
    // Honour the user's disabled-provider list. This scan was the ONLY model
    // selector in the codebase that read key presence without also consulting
    // `isProviderDisabled` (compare council/leader.ts resolveParticipants:322/337/343
    // and buildCouncilCandidatePool:388), so a stale key for a provider the user
    // had switched OFF still won a role slot. Downstream that is fatal, not
    // cosmetic: sprint-runner passes `roleAssignments.get("Architect").modelId`
    // into `runCouncil` as its session model, and `resolveParticipants` returns
    // `[]` for a DISABLED provider — so sprint 1 Planning bailed with "No
    // reachable provider" on every run. Measured 2026-09-04: with
    // disabledProviders ["xai","zai","opencode-go","deepseek"] and a stale
    // opencode-go key present, Architect resolved to `opencode/glm-5.1` and
    // resolveParticipants returned 0 participants.
    if (isProviderDisabled(p)) continue;
    try {
      await loadKeyForProvider(p);
    } catch {
      continue;
    }
    inventory.push(...getTextModelsForProvider(p));
  }
  if (inventory.length === 0) return out;

  // EE-driven override: ask the experience brain for the best (model,tier)
  // per role, given accumulated past-performance signals. routeModel returns
  // null when no EE core is installed, in which case role-registry falls
  // back to its tier-preference cold-start logic.
  const eeRouteOverride = async (slot: RoleSlot): Promise<EERouteResult | null> => {
    const task = describeRoleTask(slot);
    try {
      return await eeRouteModel(
        task,
        { role: slot, sessionModel: sessionModelId, source: "product-loop" },
        "muonroi-cli",
      );
    } catch {
      return null;
    }
  };

  const result = await resolveRoles({ inventory, eeRouteOverride });
  if (result.kind !== "ok") return out;
  for (const [slot, a] of Object.entries(result.roles)) {
    out.set(slot as RoleSlot, { modelId: a.model, provider: a.provider, tier: a.tier });
  }
  return out;
}

/**
 * Slot → human-readable task description fed to EE's routeModel. The brain
 * uses this string as the primary classification key, so phrasing matters:
 * keep it specific to the role's actual deliverable.
 */
function describeRoleTask(slot: RoleSlot): string {
  switch (slot) {
    case "PO":
      return "product owner: clarify product spec and acceptance criteria";
    case "Architect":
      return "software architect: design module boundaries and data flow";
    case "Implementer":
      return "implementer: write production code from a spec";
    case "Tester":
      return "tester: design and write unit/integration tests";
    case "Reviewer":
      return "code reviewer: critique code for bugs, perf, and clarity";
    case "Customer":
      return "customer proxy: validate that built feature meets user need";
    default:
      return `role ${String(slot)}`;
  }
}
