/**
 * app-hook-contract.test.ts — the safety net for splitting app.tsx (`App`) by responsibility.
 *
 * The golden file is the flattened hook sequence of `App` at develop 87ab4bf0 (see
 * app-logic/__tests__/hook-contract-collect.ts): `useAppLogic` is descended into, so the golden is the
 * useAppLogic golden followed by App's own hooks (the second useAgentInputBridge, scroll geometry, rail and
 * sprint-stage state, the watchlist baseline). Moving App's derivation or JSX into app-view/ modules, or
 * useAppLogic's hooks into app-logic/hooks/, must leave it byte-identical. Do not regenerate the golden to
 * make a move pass.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectHookContract } from "../app-logic/__tests__/hook-contract-collect.js";

const APP = fileURLToPath(new URL("../app.tsx", import.meta.url));
const GOLDEN = new URL("./app-hook-contract.golden.txt", import.meta.url);
const UAL_GOLDEN = new URL("../app-logic/__tests__/hook-contract.golden.txt", import.meta.url);

describe("App hook contract", () => {
  it("keeps the flattened hook sequence and every deps array byte-identical", () => {
    const actual = `${collectHookContract(APP, "App").join("\n")}\n`;
    const golden = readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n");
    expect(actual).toBe(golden);
  });

  it("starts with useAppLogic's own contract (App calls it first)", () => {
    const app = readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n");
    const ual = readFileSync(UAL_GOLDEN, "utf8").replace(/\r\n/g, "\n");
    expect(app.startsWith(ual)).toBe(true);
    expect(app.slice(ual.length).split("\n").filter(Boolean)).toContain("useAgentInputBridge");
  });
});
