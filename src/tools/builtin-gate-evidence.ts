/**
 * One job: feed run_gate and verification_run outcomes to the push gate's
 * ledger by wrapping those two tools' execute in place.
 */

import type { ToolSet } from "ai";
import { logger } from "../utils/logger.js";
import { nextGitSafetySeq, recordGateRun, recordVerificationRun } from "./git-safety.js";

/**
 * Feed `run_gate` and `verification_run` outcomes to the push gate's ledger
 * (git-safety.ts). run_gate runs a recipe gate verbatim, so a pass counts;
 * verification_run runs a subset of test files, so only its FAILURES gate a
 * push. Refused/unavailable calls ran nothing and are not recorded.
 */
export function recordGateEvidence(tools: ToolSet, sessionKey: string, cwd: string): void {
  const runGate = tools.run_gate as { execute?: (input: any, ctx: any) => Promise<unknown> } | undefined;
  if (runGate?.execute) {
    const original = runGate.execute;
    runGate.execute = async (input: any, ctx: any) => {
      const startSeq = nextGitSafetySeq();
      const out = await original(input, ctx);
      if (
        typeof out === "string" &&
        typeof input?.command === "string" &&
        !/^ERROR: run_gate_(?:refused|unavailable)/.test(out)
      )
        recordGateRun(sessionKey, cwd, input.command, !out.startsWith("ERROR"), startSeq);
      return out;
    };
  }
  const verification = tools.verification_run as { execute?: (input: any, ctx: any) => Promise<unknown> } | undefined;
  if (verification?.execute) {
    const original = verification.execute;
    verification.execute = async (input: any, ctx: any) => {
      const out = await original(input, ctx);
      if (typeof out === "string" && out.startsWith("{") && Array.isArray(input?.files)) {
        try {
          const parsed = JSON.parse(out) as { success?: unknown; output?: unknown };
          // Only a run that launched a runner carries `exit=`; argument
          // rejections are not test outcomes.
          if (typeof parsed.output === "string" && /\nexit=/.test(parsed.output))
            recordVerificationRun(sessionKey, input.files, parsed.success === true);
        } catch (err) {
          logger.file("warn", "orchestrator", "[git-safety] verification_run result not parseable", {
            operation: "recordGateEvidence",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return out;
    };
  }
}
