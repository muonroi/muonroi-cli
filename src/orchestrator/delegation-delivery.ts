/**
 * Delivery/ACK bookkeeping of one DelegationManager: which saved results reached main whole
 * (inline notice or a read to the end), the host ACK once a completed model turn processed them,
 * the stale-delivery sweep that ACKs a delivered result after STALE_DELIVERY_TURNS turns, and
 * the owner ACK write itself.
 */
import type { ToolResult } from "../types/index";
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import type { DelegationHost } from "./delegation-host.js";
import { loadDelegation, readRecord, type StoredDelegation, writeRecord } from "./delegation-store.js";

/**
 * A saved result whose COMPLETE body reached main: inline in a completion
 * notice (`via: "notice"`, sequenced by consumption order) or as a
 * delegation_read that returned it to its end (`via: "read"`).
 */
export interface FullDelivery {
  id: string;
  resultVersion: string;
  via: "notice" | "read";
  seq: number;
}

/** One manager's delivery bookkeeping (in memory; the durable half lives on the job records). */
export interface DeliveryState {
  /**
   * Full deliveries waiting for a model turn to process them. The ACK exists to
   * keep unprocessed results out of the working-context archive
   * (working-context.ts outstanding-job protection and checkpoint replacement);
   * a result the host delivered whole and a completed model turn read IS
   * processed, so the host ACKs it ({@link acknowledgeProcessed}) instead of
   * spending a model step on delegation_ack (147 calls in 4edc02516a92).
   */
  fullDeliveries: Map<string, FullDelivery>;
  deliverySeq: number;
  /**
   * Delivered-but-unacknowledged jobs the stale-delivery guard watches
   * ({@link ackStaleDeliveries}). `null` until first hydrated from disk, so a
   * resumed session also covers deliveries made by an earlier process.
   */
  staleCandidates: Set<string> | null;
  lastSweptTurnStart: string | undefined;
}

export function createDeliveryState(): DeliveryState {
  return { fullDeliveries: new Map(), deliverySeq: 0, staleCandidates: null, lastSweptTurnStart: undefined };
}

/**
 * Completed model turns after which a delivered, still-unacknowledged result
 * counts as processed. In c2fda568be6b all 23 ACKed jobs were ACKed within 1-2
 * completed turns of delivery (acknowledgedAt vs the turn rows). Of the 10
 * that never were, 7 had 18-33 completed turns after delivery and 3 had 0-1
 * (their wake turns errored), so 3 leaves margin over every observed ACK.
 */
export const STALE_DELIVERY_TURNS = 3;

/** Watermark: notices consumed at or before this sequence were in a turn's starting prompt. */
export function currentDeliverySeq(state: DeliveryState): number {
  return state.deliverySeq;
}

export function noteFullDelivery(
  state: DeliveryState,
  id: string,
  resultVersion: string,
  via: FullDelivery["via"],
): void {
  if (process.env.MUONROI_BACKGROUND_CHILD === "1") return;
  state.fullDeliveries.set(`${id}\n${resultVersion}`, {
    id,
    resultVersion,
    via,
    seq: ++state.deliverySeq,
  });
}

export function trackDelivered(state: DeliveryState, id: string): void {
  state.staleCandidates?.add(id);
}

export function isUnackedDelivery(host: DelegationHost, record: StoredDelegation): boolean {
  const owner = host.getOwnerId();
  return (
    !!owner &&
    record.parentSessionId === owner &&
    record.status !== "running" &&
    !!record.resultVersion &&
    record.deliveredVersion === record.resultVersion &&
    record.acknowledgedVersion !== record.resultVersion
  );
}

export async function hydrateStaleCandidates(host: DelegationHost, state: DeliveryState): Promise<Set<string>> {
  if (state.staleCandidates) return state.staleCandidates;
  // Publish the set before scanning so a delivery during the scan is tracked too.
  const ids = new Set<string>();
  state.staleCandidates = ids;
  for (const jobPath of await host.jobPaths()) {
    const record = await readRecord(jobPath);
    if (record && host.isUnackedDelivery(record)) ids.add(record.id);
  }
  return ids;
}

/**
 * Stale-delivery guard. Every other ACK path needs a signal (a whole inline
 * body, a read to the result's end, a dossier read) and each one has a gap:
 * failure notices carry no body, partial reads never reach the end, a
 * restart drops the in-memory map. Without a backstop "outstanding" is
 * permanent for a result the model already saw, and working-context keeps
 * every turn that mentions it verbatim (c2fda568be6b: 10 of 33 jobs, ~830k
 * tokens, compaction saved 0). A delivered result that
 * {@link STALE_DELIVERY_TURNS} completed turns have started after, without
 * being ACKed, counts as processed. Counted per turn on the job record, so
 * it survives restarts. Returns the jobIds ACKed.
 */
export async function ackStaleDeliveries(
  host: DelegationHost,
  state: DeliveryState,
  turnStartedAt: string,
): Promise<string[]> {
  if (process.env.MUONROI_BACKGROUND_CHILD === "1" || !host.getOwnerId()) return [];
  // One count per turn: a turn can append more than once (tool-engine paths).
  if (state.lastSweptTurnStart === turnStartedAt) return [];
  state.lastSweptTurnStart = turnStartedAt;
  const candidates = await host.hydrateStaleCandidates();
  const acked: string[] = [];
  for (const id of [...candidates]) {
    const jobPath = await host.jobPath(id);
    await withFileLock(jobPath, async () => {
      const current = await readRecord(jobPath);
      if (!current || !host.isUnackedDelivery(current)) {
        candidates.delete(id);
        return;
      }
      // Delivered after this turn's prompt was built: the turn could not have seen it.
      if (!current.deliveredAt || current.deliveredAt > turnStartedAt) return;
      const seen = (current.deliveredTurnsSeen ?? 0) + 1;
      current.deliveredTurnsSeen = seen;
      if (seen >= STALE_DELIVERY_TURNS) {
        current.acknowledgedVersion = current.resultVersion;
        current.acknowledgedAt ??= new Date().toISOString();
        candidates.delete(id);
        acked.push(id);
        logger.file("info", "orchestrator", "Stale-delivery ACK: result seen by completed turns", {
          id,
          turns: seen,
        });
      }
      await writeRecord(jobPath, current);
    });
  }
  return acked;
}

/**
 * ACK every full delivery a completed model turn processed: notices consumed
 * before that turn started (`visibleNoticeSeq`), and delegation_read results
 * the turn's model saw (`readResultTexts`: tool-result texts followed by a
 * later assistant step). Returns the acknowledged jobIds. Never throws.
 */
export async function acknowledgeProcessed(
  host: DelegationHost,
  state: DeliveryState,
  visibleNoticeSeq: number,
  readResultTexts: readonly string[],
  turnStartedAt?: string,
): Promise<string[]> {
  const acked: string[] = [];
  for (const [key, entry] of [...state.fullDeliveries]) {
    const seen =
      entry.via === "notice"
        ? entry.seq <= visibleNoticeSeq
        : readResultTexts.some((text) => text.includes(`jobId=${entry.id}\nresultVersion=${entry.resultVersion}\n`));
    if (!seen) continue;
    state.fullDeliveries.delete(key);
    try {
      const result = await host.acknowledge(entry.id, entry.resultVersion);
      if (result.success) acked.push(entry.id);
      else
        logger.file("info", "orchestrator", "Auto-ACK skipped: result changed or not delivered to this owner", {
          id: entry.id,
          via: entry.via,
          output: result.output,
        });
    } catch (err) {
      logger.warn("orchestrator", "Auto-ACK of a processed delegation result failed", {
        id: entry.id,
        via: entry.via,
        error: String(err),
      });
    }
  }
  if (turnStartedAt) {
    try {
      acked.push(...(await host.ackStaleDeliveries(turnStartedAt)));
    } catch (err) {
      logger.warn("orchestrator", "Stale-delivery ACK sweep failed", { error: String(err) });
    }
  }
  return acked;
}

export async function acknowledge(host: DelegationHost, id: string, version: string): Promise<ToolResult> {
  if (process.env.MUONROI_BACKGROUND_CHILD === "1")
    return { success: false, output: "Only main may acknowledge owner results." };
  const record = await host.getById(id);
  if (!record) return { success: false, output: `Delegation "${id}" not found for this session.` };
  const jobPath = await host.jobPath(id);
  return withFileLock(jobPath, async () => {
    const current = await loadDelegation(jobPath);
    if (
      !host.canAccess(current) ||
      current.status === "running" ||
      !version ||
      current.resultVersion !== version ||
      current.deliveredVersion !== version
    ) {
      return {
        success: false,
        output: `Cannot acknowledge "${id}": read the current completed result and supply its resultVersion.`,
      };
    }
    current.acknowledgedVersion = version;
    current.acknowledgedAt ??= new Date().toISOString();
    await writeRecord(jobPath, current);
    return { success: true, output: `Acknowledged jobId=${id} resultVersion=${version}.` };
  });
}
