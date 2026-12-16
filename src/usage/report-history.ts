import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendDiagnostic, listDiagnosticDays, readReportEvents } from "../utils/logger.js";
import { muonroiHome } from "../utils/muonroi-home.js";

// The old daily files are read-only. A migration day can contain both
// formats, with events from the previous version preceding the new stream.
const reports = {
  cost: ["usage", "usage", "cost-log"],
  decision: ["usage", "usage", "decision-log"],
  budget: ["pil", "pil", "budget-log"],
  health: ["integration", "usage", "integration-health"],
} as const;

type Report = keyof typeof reports;

export function reportDays(report: Report, home = muonroiHome()): string[] {
  const [, folder, prefix] = reports[report];
  const dir = join(home, folder);
  const days = new Set<string>();
  try {
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix + "-")) continue;
        const day = /-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1];
        if (day) days.add(day);
      }
    }
  } catch (error) {
    appendDiagnostic("warn", "usage", "Could not list legacy reports", { report, error }, home);
  }
  for (const day of listDiagnosticDays(home)) days.add(day);
  return [...days].sort();
}

export function reportRows<T>(report: Report, day = new Date().toISOString().slice(0, 10), home = muonroiHome()): T[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const [namespace, folder, prefix] = reports[report];
  const file = join(home, folder, prefix + "-" + day + ".jsonl");
  const rows: T[] = [];
  try {
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line) as T);
        } catch (err) {
          // SyntaxError messages can contain a fragment of the raw payload.
          appendDiagnostic(
            "warn",
            "usage",
            "Invalid legacy report row",
            { report, day, error: (err as Error).name },
            home,
          );
        }
      }
    }
  } catch (error) {
    appendDiagnostic("warn", "usage", "Could not read legacy report", { report, day, error }, home);
  }
  return rows.concat(readReportEvents<T>(namespace, report, day, home));
}
