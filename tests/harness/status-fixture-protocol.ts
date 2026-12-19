/**
 * Spec side of the trigger/receipt protocol of `fixtures/orchestrator-status-entry.ts`.
 *
 * Step N is one trigger file the spec writes once and one receipt file the fixture writes
 * once. Neither file is ever rewritten: rewriting raced the other side's read, and on
 * Windows a file written a moment ago can still be locked, so a fixture read threw EBUSY
 * under load and the uncaught error made the CLI exit before it wrote the next receipt.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitUntil } from "./helpers.js";

export interface StatusReceipt {
  command: string;
  error?: string;
  rootModel: string;
  rootProvider: string;
  helper: string;
  displayed: { model: string; provider: string };
}

/** The receipt once it is complete and readable; undefined while it is missing, locked or half-written. */
function readReceipt(path: string): StatusReceipt | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as StatusReceipt;
  } catch (err) {
    console.error(`[status-fixture] receipt ${path} not readable yet, retrying:`, (err as Error).message);
    return undefined;
  }
}

/** Sends step `step` of the fixture protocol and returns the fixture's receipt for it. */
export async function sendStatusCommand(home: string, step: number, command: string): Promise<StatusReceipt> {
  writeFileSync(join(home, `status-trigger-${step}.txt`), command);
  const path = join(home, `status-receipt-${step}.json`);
  const label = `status receipt ${step} (${command})`;
  let receipt: StatusReceipt | undefined;
  await waitUntil(
    () => {
      receipt = readReceipt(path);
      return receipt !== undefined;
    },
    { timeoutMs: 10_000, label },
  );
  if (!receipt) throw new Error(`${label}: waitUntil returned without a receipt`);
  return receipt;
}
