/**
 * late-bound.ts: field views refuse keys the owner lacks, read and write the owner at use
 * time, keep members as descriptors — and every late-bound view the Agent builds names only
 * fields the Agent has (the runtime half of the type check the private fields cannot get).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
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
    "flowRunHost",
  ];

  it.each(BUILDERS)("%s builds, and each same-named accessor reads the Agent's field", (builder) => {
    const view = agent[builder]();
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(view))) {
      if (!descriptor.get || !(key in agent)) continue;
      expect(view[key], key).toBe(agent[key]);
    }
  });
});

/**
 * `key in owner` only sees a field that exists as an own property. A field declared without an
 * initializer exists before its first write only under define semantics for class fields
 * (useDefineForClassFields / ES2022 targets); under assign semantics it does not, and the view
 * build would throw on the first turn. So every field a late-bound view names must have an
 * initializer or an unconditional constructor assignment — checked here statically on the
 * source, independent of how this test run happens to emit class fields.
 */
describe("every field a late-bound view names exists without relying on class-field emit semantics", () => {
  const source = readFileSync(join(__dirname, "..", "orchestrator.ts"), "utf8");
  const classBody = source.slice(source.indexOf("export class Agent {"));
  // CRLF-safe: biome writes CRLF on Windows (biome.json lineEnding), git stores LF.
  const lines = classBody.split(/\r?\n/);

  /** True when the statement starting at `start` assigns at bracket depth 0 (`=`, not `=>`/`==`). */
  const hasInitializer = (start: number): boolean => {
    let depth = 0;
    const text = lines.slice(start, start + 40).join("\n");
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (c === "(" || c === "{" || c === "[") depth++;
      else if (c === ")" || c === "}" || c === "]") depth--;
      else if (c === ";" && depth === 0) return false;
      else if (c === "=" && depth === 0 && text[i + 1] !== ">" && text[i + 1] !== "=" && !"=!<>".includes(text[i - 1]!))
        return true;
    }
    return false;
  };

  const MODIFIERS = String.raw`(?:(?:private|protected|public|readonly|static|declare)\s+)*`;
  const fieldRe = new RegExp(String.raw`^  ${MODIFIERS}([A-Za-z_$][\w$]*)[?!]?\s*[:=]`);
  const accessorRe = new RegExp(String.raw`^  ${MODIFIERS}(?:get|set)\s+([A-Za-z_$][\w$]*)\s*\(`);
  const fields = new Map<string, boolean>();
  const accessors = new Set<string>();
  lines.forEach((line, i) => {
    const accessor = accessorRe.exec(line);
    if (accessor) {
      accessors.add(accessor[1]!);
      return;
    }
    const field = fieldRe.exec(line);
    if (field && !fields.has(field[1]!)) fields.set(field[1]!, hasInitializer(i));
  });

  const ctorStart = lines.findIndex((l) => l.startsWith("  constructor("));
  const ctorEnd = lines.findIndex((l, i) => i > ctorStart && l === "  }");
  const assignedInCtor = new Set(
    lines
      .slice(ctorStart, ctorEnd)
      .map((l) => /^ {4}this\.([A-Za-z_$][\w$]*)\s*=(?![=>])/.exec(l)?.[1])
      .filter((name): name is string => name !== undefined),
  );

  const listed = new Set<string>();
  for (const list of source.matchAll(/\b(?:ro|rw):\s*\[([^\]]*)\]/g))
    for (const key of list[1]!.matchAll(/"([^"]+)"/g)) listed.add(key[1]!);

  it("parses the class (sanity)", () => {
    expect(ctorStart).toBeGreaterThan(0);
    expect(ctorEnd).toBeGreaterThan(ctorStart);
    expect(listed.size).toBeGreaterThan(40);
    expect(fields.get("session")).toBe(true);
    expect(assignedInCtor.has("bash")).toBe(true);
    expect(accessors.has("permissionMode")).toBe(true);
  });

  it("each listed key is an accessor, an initialized field, or assigned unconditionally in the constructor", () => {
    const unsafe = [...listed].filter(
      (key) => !accessors.has(key) && !(fields.has(key) && (fields.get(key) || assignedInCtor.has(key))),
    );
    expect(unsafe).toEqual([]);
  });
});
