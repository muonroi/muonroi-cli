/**
 * hook-contract.test.ts — the safety net for splitting use-app-logic.tsx by responsibility (phase 2).
 *
 * The golden file is the flattened hook sequence of `useAppLogic` at d0821c9c (see hook-contract-collect.ts):
 * hook order, the binding each hook initialises, and every deps array — the incomplete ("FROZEN") ones
 * included. Moving code into keys/commands/flows modules or into custom hooks must leave it byte-identical;
 * a diff here means a move changed hook order or a closure's staleness, i.e. behaviour. Do not regenerate
 * the golden to make a move pass.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectHookContract } from "./hook-contract-collect.js";

const UAL = fileURLToPath(new URL("../../use-app-logic.tsx", import.meta.url));
const GOLDEN = new URL("./hook-contract.golden.txt", import.meta.url);

describe("useAppLogic hook contract", () => {
  it("keeps the flattened hook sequence and every deps array byte-identical", () => {
    const actual = `${collectHookContract(UAL, "useAppLogic").join("\n")}\n`;
    const golden = readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n");
    expect(actual).toBe(golden);
  });

  it("follows repo-local hooks into their bodies instead of recording the call", () => {
    // useLiveState (./live-state.ts) is flattened in: its useState/useRef/useCallback appear, its name does not.
    const golden = readFileSync(GOLDEN, "utf8");
    expect(golden).not.toMatch(/^useLiveState/m);
    expect(golden).toMatch(/^useCallback set deps=\[\]$/m);
  });
});
