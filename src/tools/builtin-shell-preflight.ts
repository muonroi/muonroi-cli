/**
 * One job: the bash tool's pre-execution guards — destructive-op revert,
 * autoCommit:false git writes, hook bypass, broad/foreign staging, the push
 * gate and the commit LSP gate. Returns the BLOCKED text to hand back, or the
 * push-gate result the run's footer needs. Never runs the command.
 */

import { logger } from "../utils/logger.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import {
  analyzeGitCommand,
  checkDestructiveOp,
  checkForeignStaging,
  checkHookBypass,
  checkPushGate,
  checkSensitiveStaging,
  commitBlockedMessage,
  detectBlockedGitSubcommand,
  gitTopLevel,
  type PushGateResult,
  pushBlockedMessage,
} from "./git-safety.js";
import { requiredTestGates, resolveGateCatalog } from "./run-gate.js";

export async function runBashPreflight(
  ctx: BuiltinToolContext,
  cmd: string,
): Promise<string | { pushGate?: PushGateResult }> {
  const { bash, gitSafetyKey } = ctx;
  const _prefixBlock = (kind: string, msg: string): string => `BLOCKED (${kind}): ${msg}`;
  // Git safety (pre-execution). Block `git push` while a verification
  // command failed this session and was not re-run green; warn on broad
  // `git add -A` / `git commit -a` when sensitive paths exist. Applied to
  // BOTH foreground and background paths. See git-safety.ts for the audit
  // motivation (session 18285908637a). gitSafetyKey is STABLE per process
  // (or the real sessionId) — unlike repeatKey, whose anon fallback changes
  // on every registry rebuild and would silently drop the gate across turns.
  // Destructive-op guard (pre-execution, any permission mode): block a
  // command that would irreversibly discard uncommitted work (git
  // checkout --/restore/reset --hard/clean, git stash drop/clear, or rm of
  // a tracked file) when there is actually work at risk. Routed as
  // `destructive-revert` so the tool-engine shows the safety askcard
  // interactively and hard-blocks headless (autonomous sub-agents) — the
  // fix for the /ideal plan-adherence agent silently reverting user files.
  const destructive = checkDestructiveOp(cmd, bash.getCwd());
  if (destructive.blocked) {
    return _prefixBlock("destructive-revert", destructive.message);
  }

  const gitShape = analyzeGitCommand(cmd);

  // Gap (b): a project's `.muonroi-cli/settings.json` `{"autoCommit": false}`
  // disables the CLI's own auto-commit — honour the same policy for a raw
  // history/ref-writing git subcommand reached via the bash tool (commit,
  // merge, cherry-pick, rebase, am, revert, commit-tree, update-ref, tag,
  // push, pull, or a user alias resolving to one of those), otherwise the
  // model just routes around the setting. `detectBlockedGitSubcommand`
  // scans the RAW command (quotes included, so `sh -c "git commit ..."`
  // cannot hide from it — round-2 refuter finding) — see its own doc
  // comment in git-safety.ts. Pre-execution, any permission mode.
  {
    const { isAutoCommitDisabledByProject } = await import("../orchestrator/auto-commit.js");
    if (isAutoCommitDisabledByProject()) {
      const blocked = detectBlockedGitSubcommand(cmd, bash.getCwd());
      if (blocked.blocked) {
        return _prefixBlock(
          "git-safety",
          `this project's .muonroi-cli/settings.json sets "autoCommit": false — ` +
            `\`git ${blocked.subcommand}\`${blocked.viaAlias ? ` (via alias \`git ${blocked.viaAlias}\`)` : ""} ` +
            "via the bash tool is disabled to match. Ask the user before committing/pushing despite this setting.",
        );
      }
    }
  }

  // Hook bypass (`--no-verify`, `commit -n`, `-c core.hooksPath=`,
  // `HUSKY=0`, `git config core.hooksPath`): the repo's hooks are its gate.
  const hookBlock = checkHookBypass(gitShape);
  if (hookBlock.blocked) return _prefixBlock("git-safety", hookBlock.message);

  // Hard-block broad staging when sensitive files are present, or when it
  // would sweep dirty paths this session did not write (user WIP, CLI
  // artifacts). PRE-EXECUTION regardless of permission mode.
  if (gitShape.isBroadStage) {
    const stagingBlock = checkSensitiveStaging(bash.getCwd());
    if (stagingBlock.blocked) {
      return _prefixBlock("git-safety", stagingBlock.message);
    }
    const foreignBlock = checkForeignStaging(gitSafetyKey, bash.getCwd(), gitShape);
    if (foreignBlock.blocked) return _prefixBlock("git-safety", foreignBlock.message);
  }
  // Push gate: a passing run of the recipe's test gate after the last
  // native write. The catalog is resolved only inside a git work tree —
  // outside one there is nothing to push, and the recipe scan of a large
  // non-repo directory is unbounded (measured 51s on os.tmpdir()).
  let pushGate: PushGateResult | undefined;
  if (gitShape.isPush) {
    const pushCwd = bash.getCwd();
    const catalog = gitTopLevel(pushCwd) ? resolveGateCatalog(pushCwd) : undefined;
    pushGate = checkPushGate(
      gitSafetyKey,
      catalog ? { cwd: pushCwd, requiredGates: requiredTestGates(catalog), gateSource: catalog.source } : undefined,
    );
    if (pushGate.blocked) {
      return _prefixBlock("git-safety", pushBlockedMessage(pushGate));
    }
    if (pushGate.warning)
      logger.file("warn", "orchestrator", "[git-safety] push allowed without a test gate", {
        cwd: pushCwd,
        warning: pushGate.warning,
      });
  }

  // G1 follow-up: a raw bash `git commit` must not bypass the LSP commit
  // gate that the `git_commit` tool + auto-commit backstop enforce. Derive
  // the to-be-committed paths from git state and block (pre-exec, never run
  // the commit) if any staged source file has a severity-1 LSP error. The
  // gate is fail-OPEN (LSP slow/down → allow) and self-disables under
  // MUONROI_COMMIT_GATE=0 / the unit-test suite. Lazy-import keeps the
  // LSP-heavy module off the hot bash path (mirrors git_commit below).
  if (gitShape.isCommit) {
    const { gateStagedPaths, isCommitGateEnabled, pathsForCommitGate } = await import("../orchestrator/auto-commit.js");
    if (isCommitGateEnabled()) {
      const commitCwd = bash.getCwd();
      const paths = await pathsForCommitGate(commitCwd, {
        broadAdd: gitShape.isBroadAdd,
        commitAll: gitShape.isCommitAll,
      });
      if (paths.length > 0) {
        const gate = await gateStagedPaths(commitCwd, paths);
        if (!gate.ok) {
          return _prefixBlock("git-safety", commitBlockedMessage(gate.summary));
        }
      }
    }
  }
  return { pushGate };
}
