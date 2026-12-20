/**
 * Role pins (user-settings roleModels) that name a disabled model must not be used. getRoleModel already
 * skips them; these three readers went through the raw getRoleModels() map instead:
 *   - workflow/config-bridge.ts resolveModelIdForRole → the FLOW planning config,
 *   - council/leader.ts resolveLeaderModelDetailed → role pins on the session provider join the tier pick,
 *   - council/panel-select.ts pinnedMemberModels → a pinned flagship member is kept by the tier policy.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as registry from "../../models/registry.js";
import * as keychain from "../../providers/keychain.js";
import * as runtime from "../../providers/runtime.js";
import type { ModelInfo } from "../../types/index.js";
import * as settings from "../../utils/settings.js";
import { buildPlanningConfig } from "../../workflow/config-bridge.js";
import { resolveLeaderModelDetailed } from "../leader.js";
import { pinnedMemberModels } from "../panel-select.js";

const catalog: ModelInfo[] = [
  { id: "ddm-session-mid", provider: "stepfun", tier: "balanced" } as ModelInfo,
  { id: "ddm-pinned-top", provider: "stepfun", tier: "premium" } as ModelInfo,
  { id: "ddm-other-top", provider: "openai", tier: "premium" } as ModelInfo,
];
const DISABLED = "ddm-pinned-top";

function stubCatalog(): void {
  vi.spyOn(registry, "getModelInfo").mockImplementation((id) => catalog.find((m) => m.id === id));
  // The session provider's own rows exclude the pinned model: only the role pin can introduce it.
  vi.spyOn(registry, "getTextModelsForProvider").mockImplementation((p) =>
    catalog.filter((m) => m.provider === p && m.id !== DISABLED),
  );
  vi.spyOn(runtime, "detectProviderForModel").mockImplementation(
    (id) =>
      (catalog.find((m) => m.id === id)?.provider ?? "stepfun") as ReturnType<typeof runtime.detectProviderForModel>,
  );
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id === DISABLED);
}

beforeAll(async () => {
  await registry.loadCatalog();
});
afterEach(() => vi.restoreAllMocks());

describe("disabled role pins are not used", () => {
  it("leader tier pick ignores a disabled role pin on the session provider", async () => {
    stubCatalog();
    vi.spyOn(keychain, "getConfiguredProviders").mockResolvedValue(["stepfun"]);
    vi.spyOn(settings, "getRoleModel").mockImplementation((role) =>
      role === "leader" ? "ddm-session-mid" : undefined,
    );
    vi.spyOn(settings, "getRoleModels").mockReturnValue({ leader: "ddm-session-mid", implement: DISABLED });

    const resolved = await resolveLeaderModelDetailed("ddm-session-mid");

    expect(resolved.modelId).toBe("ddm-session-mid");
    expect(resolved.promotedFrom).toBeUndefined();
  });

  it("pinnedMemberModels drops a disabled pinned member", () => {
    stubCatalog();
    vi.spyOn(settings, "getRoleModels").mockReturnValue({ implement: DISABLED, verify: "ddm-other-top" });

    expect([...pinnedMemberModels()]).toEqual(["ddm-other-top"]);
  });

  it("the FLOW planning config never names a disabled role pin", () => {
    // Real settings files (no settings spies): the bridge must use the filtered role-model getter.
    const home = mkdtempSync(join(tmpdir(), "ddm-flow-home-"));
    const saved = process.env.MUONROI_CLI_HOME;
    process.env.MUONROI_CLI_HOME = home;
    try {
      const session = registry.MODELS.find((m) => m.provider && m.tier)!;
      // A pin on another provider than the session's, so the session-provider fallback cannot coincide with it.
      const pinned = registry.MODELS.find((m) => m.provider && m.tier && m.provider !== session.provider)!;
      writeFileSync(join(home, "user-settings.json"), JSON.stringify({ roleModels: { verify: pinned.id } }));
      expect(Object.values(buildPlanningConfig(session.id).models)).toContain(pinned.id);

      writeFileSync(
        join(home, "user-settings.json"),
        JSON.stringify({ roleModels: { verify: pinned.id }, disabledModels: [pinned.id] }),
      );
      expect(Object.values(buildPlanningConfig(session.id).models)).not.toContain(pinned.id);
    } finally {
      if (saved === undefined) delete process.env.MUONROI_CLI_HOME;
      else process.env.MUONROI_CLI_HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
