import { reportDays, reportRows } from "../usage/report-history.js";
import { appendReportEvent } from "../utils/logger.js";
import type { IntentDetectionTrace } from "./types.js";

export type IntentTraceSnapshot = IntentDetectionTrace;

export interface PilLayerSnapshot {
  name: string;
  charsBefore: number;
  charsAfter: number;
  charsDelta: number;
  durationMs: number;
}

export interface PilBudgetLogEntry {
  ts: number;
  sessionId: string | null;
  taskType: string | null;
  domain: string | null;
  confidence: number;
  rawChars: number;
  enrichedChars: number;
  totalDeltaChars: number;
  totalMs: number;
  layers: PilLayerSnapshot[];
  fallbackReason: string | null;
  intentDetection: IntentTraceSnapshot | null;
}

export async function appendPilLog(entry: PilBudgetLogEntry): Promise<void> {
  appendReportEvent("pil", "budget", entry);
}

export async function listPilLogDates(): Promise<string[]> {
  return reportDays("budget");
}

export async function readPilLog(date: string): Promise<PilBudgetLogEntry[]> {
  return reportRows<PilBudgetLogEntry>("budget", date);
}
