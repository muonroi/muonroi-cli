/**
 * late-bound.ts: field views refuse keys the owner lacks, read and write the owner at use
 * time, keep members as descriptors — and every late-bound view the Agent builds names only
 * fields the Agent has (the runtime half of the type check the private fields cannot get).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import * as settings from "../../utils/settings.js";
import { lateBound, lateBoundOn, liveFields } from "../late-bound.js";
import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

describe("liveFields", () => {
  class Owner {
    private secret = 1;
    count = 0;
    get doubled(): number {
      return this.count * 2;
    }
    peek(): number {
      return this.secret;
    }
  }

  it("reads ro fields and prototype accessors at use time, and refuses to write them", () => {
    const owner = new Owner();
    const view = liveFields<{ count: number; doubled: number }>(owner, { ro: ["count", "doubled"] });
    owner.count = 4;
    expect(view.count).toBe(4);
    expect(view.doubled).toBe(8);
    expect(() => {
      (view as { count: number }).count = 9;
    }).toThrow(TypeError);
    expect(owner.count).toBe(4);
  });

  it("writes rw fields through to the owner, private ones included", () => {
    const owner = new Owner();
    const view = liveFields<{ secret: number }>(owner, { rw: ["secret"] });
    view.secret = 7;
    expect(owner.peek()).toBe(7);
  });

  it("refuses a key the owner does not have", () => {
    expect(() => liveFields(new Owner(), { ro: ["counts"] })).toThrow('late-bound view: owner has no field "counts"');
    expect(() => liveFields(new Owner(), { rw: ["nope"] })).toThrow('late-bound view: owner has no field "nope"');
  });

  it("keeps member getters as getters and extends a base view without evaluating it", () => {
    const owner = new Owner();
    let reads = 0;
    const base = {
      get expensive() {
        reads += 1;
        return "computed";
      },
    };
    const view = lateBoundOn<{ expensive: string; count: number; inc(): void; lazy: number }, typeof base>(base)(
      owner,
      { ro: ["count"] },
      {
        inc: () => {
          owner.count += 1;
        },
        get lazy() {
          return owner.count + 100;
        },
      },
    );
    expect(reads).toBe(0);
    view.inc();
    expect(view.count).toBe(1);
    expect(view.lazy).toBe(101);
    expect(view.expensive).toBe("computed");
    expect(reads).toBe(1);
    const plain = lateBound<{ count: number }>()(owner, { ro: ["count"] }, {});
    expect(plain.count).toBe(1);
  });
});

describe("every Agent late-bound view names only Agent fields", () => {
  let agent: AnyAgent;

  beforeAll(async () => {
    await loadCatalog();
  });

  beforeEach(() => {
    const found = MODELS.find((row) => row.provider);
    if (!found) throw new Error("No catalog fixture with a provider");
    vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
    vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
    agent = new Agent("fixture-key", undefined, found.id, 5, {
      persistSession: false,
      executionRole: "infrastructure" as never,
    });
  });

  afterEach(async () => {
    await agent.cleanup();
    vi.restoreAllMocks();
  });

  const BUILDERS = [
    "transcriptHost",
    "delegationHost",
    "deliveryHost",
    "councilFlowHost",
    "productLoopFlowHost",
    "_turnRunnerDepsBase",
    "_buildMessageProcessorDeps",
    "_buildBatchTurnRunnerDeps",
    "turnHost",
    "turnStateHost",
    "authHost",
    "sessionResetHost",
    "modelBindingHost",
    "compactionSettingsHost",
    "cacheBreakHost",
  ];

  it.each(BUILDERS)("%s builds, and each same-named accessor reads the Agent's field", (builder) => {
    const view = agent[builder]();
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(view))) {
      if (!descriptor.get || !(key in agent)) continue;
      expect(view[key], key).toBe(agent[key]);
    }
  });
});
