/**
 * One job: hold the session's permission mode and the depth-counted autonomous (/ideal)
 * elevation over it, and say which mode a worker launches at. Moved from orchestrator.ts
 * (Agent split phase 4); the Agent keeps `permissionMode` as an accessor over this state and
 * one-line delegators for the elevation pair council-flows.ts calls.
 */

import { appendDecisionLog } from "../usage/decision-log.js";
import { logger } from "../utils/logger.js";
import type { PermissionMode } from "../utils/permission-mode.js";

/** What a user permission change reaches on the Agent, read at call time. */
export interface PermissionOwner {
  readonly delegations: { setPermissionMode(mode: PermissionMode): Promise<number> };
  readonly session: { id: string } | null;
}

export class PermissionState {
  /** Active permission mode — controls which tool calls auto-approve vs require user confirmation. */
  permissionMode: PermissionMode = "safe";
  /**
   * Number of autonomous-execution elevation scopes currently open. See
   * `beginAutonomousElevation`.
   *
   * Instance state, NOT module state and NOT a closure inside
   * `runProductLoopV1`: the counter must be scoped to exactly the thing it
   * guards, which is this instance's `permissionMode`. Module scope would make
   * two Agents share one counter; a `runProductLoopV1`-local counter would
   * start a fresh one per run, and `/ideal` re-enters (the `enter_ideal` tool
   * dispatches `runProductLoopV1` from inside a `processMessage` turn), so a
   * per-run counter would reintroduce exactly this bug across nested runs.
   */
  private permissionElevationDepth = 0;
  /**
   * The mode to put back when the LAST scope closes — set only when a scope
   * actually promoted `safe` -> `auto-edit`, so the mechanism is a strict no-op
   * for a session that was already `auto-edit` or `yolo`.
   */
  private permissionElevationRestoreTo: PermissionMode | null = null;

  /**
   * The mode a worker, council or plan review launches at: the user's own mode. An open
   * /ideal elevation is main's alone and is never handed on.
   */
  get workerMode(): PermissionMode {
    return this.permissionElevationRestoreTo ?? this.permissionMode;
  }

  /** Host UI/CLI only; no native/model tool exposes permission elevation. */
  async setPermissionModeFromUser(mode: PermissionMode, owner: PermissionOwner): Promise<number> {
    if (!["safe", "auto-edit", "yolo"].includes(mode)) throw new Error("Invalid user permission mode.");
    const previous = this.permissionMode;
    this.permissionMode = mode;
    this.permissionElevationRestoreTo = null;
    const workersUpdated = await owner.delegations.setPermissionMode(mode);
    await appendDecisionLog({
      ts: Date.now(),
      sessionId: owner.session?.id,
      kind: "permission-mode",
      taken: true,
      reason: "Explicit user permission selection",
      meta: { previous, mode, workersUpdated },
    });
    return workersUpdated;
  }

  /**
   * Open an autonomous-execution elevation scope (`/ideal` only).
   *
   * `/ideal`'s consent boundary is the preflight plan-approval askcard; once the
   * PO approves, the sprint's implement turn must apply file mutations without a
   * per-tool prompt, because in the driven product-loop context nothing answers
   * a `tool_approval_request` and the turn wedges forever. Elevating
   * `safe` -> `auto-edit` for the duration of that work is the fix; catastrophic
   * bash stays hard-blocked by permission-mode's CATASTROPHIC_PATTERNS in every
   * mode, and `yolo` is left alone.
   *
   * WHY DEPTH-COUNTED rather than the per-call `const prev = permissionMode;
   * ... finally { permissionMode = prev }` this replaces: that pattern is
   * correct only while the scopes strictly nest, and here they provably do not.
   * `sprint-runner.ts` races the isolated implement child against a wall-clock
   * deadline (`runIsolatedImplWithDeadline` -> `withIsolatedImplDeadline` ->
   * `Promise.race([work, deadline])`, sprint-runner.ts:1088). When the deadline
   * wins, the caller moves on while `work` is STILL LIVE — `controller.abort()`
   * is best-effort, and the abandoned child was measured still streaming and
   * billing for 220s / 32 steps / 29.8% of a run's spend after the run had been
   * declared dead. Its `finally` therefore lands at an arbitrary point inside a
   * later turn's elevation scope. With save/restore, the later scope captures
   * the ALREADY-ELEVATED `auto-edit` as its `prev`, the abandoned child restores
   * `safe` first, and the later scope's restore then puts `auto-edit` BACK —
   * leaving the session able to write files without asking, after every piece of
   * work that justified it has ended. Depth counting is order-independent:
   * whoever closes last restores the mode captured by whoever opened first.
   *
   * Both `/ideal` elevation sites (`processMessageFn` and `runIsolatedTask` in
   * `runProductLoopV1`) MUST go through this pair. A fix applied to only one of
   * them leaves the leak alive across the cross-site interleaving, which is the
   * reachable one. Covered by `permission-elevation.test.ts`.
   *
   * Pair every call with `endAutonomousElevation()` in a `finally`.
   */
  beginAutonomousElevation(): void {
    if (this.permissionElevationDepth === 0 && this.permissionMode === "safe") {
      this.permissionElevationRestoreTo = this.permissionMode;
      this.permissionMode = "auto-edit";
    }
    this.permissionElevationDepth += 1;
  }

  /** Close an elevation scope; restores the original mode when the last one closes. */
  endAutonomousElevation(): void {
    if (this.permissionElevationDepth === 0) {
      // Unbalanced release — a `finally` ran without its `begin`. Never let the
      // counter go negative: a negative depth would make the NEXT begin fail its
      // 0-check and silently skip the elevation, so a bookkeeping bug would turn
      // into a permission bug. Loud, because this is security-adjacent state.
      logger.error("orchestrator", "endAutonomousElevation called with no open elevation scope", {
        permissionMode: this.permissionMode,
      });
      return;
    }
    this.permissionElevationDepth -= 1;
    if (this.permissionElevationDepth > 0) return;
    const restoreTo = this.permissionElevationRestoreTo;
    this.permissionElevationRestoreTo = null;
    // Only restore when we actually promoted. If a future code path gains the
    // ability to change permissionMode mid-flight, an unconditional restore
    // could push the session BACK UP to a mode the user had just left (e.g. we
    // captured `yolo`, the user switched to `safe`, we restore `yolo`) — failing
    // open. Restoring only a promotion we made can only ever move the session
    // toward MORE restrictive, which is the safe direction to be wrong in.
    if (restoreTo !== null) this.permissionMode = restoreTo;
  }
}
