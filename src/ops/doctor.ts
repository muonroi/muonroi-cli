/**
 * src/ops/doctor.ts
 *
 * Health check runner for muonroi-cli doctor command.
 * Runs environment checks plus recorded integration diagnostics.
 *
 * Checks: bun_version, os, key_presence, ollama, dotnet, ee.health, ee.brain,
 *         qdrant, error_rate, council.mcp
 * Never throws — all checks handle errors gracefully (warn, not crash).
 */

import { spawnSync } from "node:child_process";
import { readFile } from "fs/promises";
import os from "os";
import path from "path";
import type { EEHealthResult } from "../ee/health.js";
import { healthDetailed } from "../ee/health.js";
import { describeIgnoredAmbientKeys, listStoredProviders, listSubscriptionLogins } from "../providers/keychain.js";
import { getDatabase } from "../storage/db.js";
import { integrationHealth } from "../utils/integration-health.js";
import { logger, readDiagnosticEvents } from "../utils/logger.js";
import { muonroiHome } from "../utils/muonroi-home.js";
import { loadMcpServers, loadUserSettings } from "../utils/settings.js";

export interface CheckResult {
  name: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

function icon(status: "pass" | "warn" | "fail"): string {
  return status === "pass" ? "[PASS]" : status === "warn" ? "[WARN]" : "[FAIL]";
}

export function formatDoctorReport(results: CheckResult[], version?: string): string {
  const lines: string[] = [];
  lines.push(`  muonroi-cli v${version || "unknown"}`);
  lines.push("");
  for (const r of results) {
    lines.push(`  ${icon(r.status)} ${r.name}: ${r.detail}`);
  }
  const passCount = results.filter((r) => r.status === "pass").length;
  const warnCount = results.filter((r) => r.status === "warn").length;
  const failCount = results.filter((r) => r.status === "fail").length;
  lines.push("");
  lines.push(`  Summary: ${passCount} pass, ${warnCount} warn, ${failCount} fail`);
  lines.push("");
  lines.push("  For managed Experience Engine: https://muonroi.com/cloud");
  return lines.join("\n");
}

async function checkBunVersion(): Promise<CheckResult> {
  const bunVersion = process.versions.bun;
  if (!bunVersion) {
    return { name: "bun_version", status: "fail", detail: "Not running under Bun" };
  }
  // Compare semver: need >= 1.3.13
  const [major, minor, patch] = bunVersion.split(".").map(Number);
  const ok = major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 13)));
  return {
    name: "bun_version",
    status: ok ? "pass" : "fail",
    detail: `Bun ${bunVersion}${ok ? "" : " (need >= 1.3.13)"}`,
  };
}

async function checkOS(): Promise<CheckResult> {
  return {
    name: "os",
    status: "pass",
    detail: `${os.platform()} ${os.release()} ${os.arch()}`,
  };
}

async function checkKeyPresence(): Promise<CheckResult> {
  const envKey = process.env.MUONROI_API_KEY;
  if (envKey && envKey.length > 0) {
    return {
      name: "key_presence",
      status: "pass",
      detail: "MUONROI_API_KEY set via env var",
    };
  }
  try {
    const logins = await listSubscriptionLogins();
    if (logins.length > 0) {
      return {
        name: "key_presence",
        status: "pass",
        detail: `Subscription login (primary): ${logins.join(", ")}`,
      };
    }
  } catch (err) {
    logger.warn("cli", "doctor: subscription login probe failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const stored = await listStoredProviders();
    if (stored.length > 0) {
      return {
        name: "key_presence",
        status: "pass",
        detail: `API key(s) in OS keychain: ${stored.join(", ")}`,
      };
    }
  } catch {
    /* keytar unavailable — fall through */
  }
  try {
    const settings = loadUserSettings();
    if (settings.apiKey && settings.apiKey.length > 0) {
      return {
        name: "key_presence",
        status: "warn",
        detail:
          "API key in plaintext user-settings.json — run 'muonroi-cli keys cleanup-settings' to migrate to OS keychain",
      };
    }
  } catch {
    /* settings file unreadable — fall through */
  }
  return {
    name: "key_presence",
    status: "fail",
    detail: "No API key found (run 'muonroi-cli keys set <provider>' or set MUONROI_API_KEY)",
  };
}

/** F0: surface ambient env keys that the subscription-first policy is ignoring. */
async function checkAmbientKeyPolicy(): Promise<CheckResult> {
  try {
    const notices = await describeIgnoredAmbientKeys();
    if (notices.length === 0) {
      return {
        name: "ambient_keys",
        status: "pass",
        detail: "No ambient provider keys shadowing a subscription login",
      };
    }
    return { name: "ambient_keys", status: "warn", detail: notices.join(" ") };
  } catch (err) {
    return {
      name: "ambient_keys",
      status: "warn",
      detail: `Could not inspect ambient provider keys: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function checkOllamaHealth(): Promise<CheckResult> {
  try {
    const ollamaUrl = process.env.OLLAMA_URL ?? "http://localhost:11434";
    const resp = await fetch(`${ollamaUrl.replace(/\/+$/, "")}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    return {
      name: "ollama",
      status: resp.ok ? "pass" : "warn",
      detail: resp.ok ? `Ollama reachable (${ollamaUrl})` : `Ollama responded ${resp.status}`,
    };
  } catch {
    return { name: "ollama", status: "warn", detail: "Ollama not running (optional — needed for warm-path routing)" };
  }
}

async function checkEEDetailed(): Promise<CheckResult> {
  try {
    const result: EEHealthResult = await healthDetailed();

    const serverOk = result.components.server.ok;
    const gatesOk = result.components.gates?.ok ?? true; // null if local mode
    const parts = [
      `mode=${result.mode}`,
      `circuit=${result.circuit}`,
      `server=${serverOk ? "ok" : `fail(${result.components.server.status})`}`,
    ];
    if (result.components.gates !== null) {
      parts.push(`gates=${gatesOk ? "ok" : `fail(${result.components.gates.status})`}`);
    }

    // Reachability is the SERVER component, not result.ok. A failing gates
    // sub-check (e.g. read-token scope in thin-client mode) does NOT mean the
    // EE server is unreachable — labelling it "unreachable" is a false negative
    // that contradicts a live ee_query working. See VERIFY F9.
    if (!serverOk) {
      const hint =
        result.mode === "thin-client"
          ? "Hint: check VPS experience.muonroi.com is reachable; verify ~/.experience/config.json serverBaseUrl + serverReadAuthToken"
          : "Hint: start EE locally or configure thin-client in ~/.experience/config.json";
      return {
        name: "ee.health",
        status: "warn",
        detail: `EE unreachable — ${parts.join(", ")}. ${hint}`,
      };
    }

    if (!gatesOk) {
      return {
        name: "ee.health",
        status: "warn",
        detail: `EE reachable; gates check degraded — ${parts.join(", ")}. Hint: gates needs serverReadAuthToken scope in ~/.experience/config.json`,
      };
    }

    return {
      name: "ee.health",
      status: "pass",
      detail: parts.join(", "),
    };
  } catch (err) {
    return {
      name: "ee.health",
      status: "warn",
      detail: `EE health probe failed: ${(err as Error).message} — optional, CLI works without EE`,
    };
  }
}

// Threshold: >= 50 consecutive no_match events → brain likely needs bootstrapping
const BRAIN_EMPTY_THRESHOLD = 50;

async function checkBrainEmptiness(): Promise<CheckResult> {
  try {
    const db = getDatabase();

    // Count ee_injection events with event_subtype='no_match' in last 30 days
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const row = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM interaction_logs
         WHERE event_type = 'ee_injection'
           AND event_subtype = 'no_match'
           AND created_at >= ?`,
      )
      .get(cutoff) as { cnt: number } | undefined;

    const noMatchCount = row?.cnt ?? 0;

    if (noMatchCount >= BRAIN_EMPTY_THRESHOLD) {
      return {
        name: "ee.brain",
        status: "warn",
        detail: [
          `${noMatchCount} no_match injection events in 30d — brain may need bootstrapping.`,
          `Run 'experience extract' over recent sessions to seed the brain,`,
          `then 'experience evolve' to abstract principles.`,
          `Or lower MUONROI_PIL_SCORE_FLOOR below 0.55 if matches exist but are filtered as noise.`,
        ].join(" "),
      };
    }

    if (noMatchCount > 0) {
      return {
        name: "ee.brain",
        status: "pass",
        detail: `${noMatchCount} no_match events in 30d (within normal range)`,
      };
    }

    return {
      name: "ee.brain",
      status: "pass",
      detail: "No no_match injection events in 30d",
    };
  } catch {
    // fail-open: DB may not be initialized yet
    return { name: "ee.brain", status: "pass", detail: "brain check skipped (DB unavailable)" };
  }
}

async function checkDotnet(): Promise<CheckResult> {
  // BB-aware scaffolding (muonroi-building-block) needs the .NET SDK for its
  // restore/build/modular-boundaries quality gate. Doctor previously had no
  // dotnet probe, so BB tasks had no preflight. See VERIFY F1.
  try {
    const res = spawnSync("dotnet", ["--version"], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim().length > 0) {
      return { name: "dotnet", status: "pass", detail: `dotnet ${res.stdout.trim()} — BB/.NET scaffold ready` };
    }
    return {
      name: "dotnet",
      status: "warn",
      detail: "dotnet not found (optional — needed for muonroi-building-block scaffolding + quality gate)",
    };
  } catch (err) {
    return {
      name: "dotnet",
      status: "warn",
      detail: `dotnet probe failed: ${(err as Error).message} (optional — needed for BB scaffolding)`,
    };
  }
}

async function checkQdrant(): Promise<CheckResult> {
  try {
    const qdrantUrl = process.env.QDRANT_URL ?? "http://localhost:6333";
    const resp = await fetch(`${qdrantUrl.replace(/\/+$/, "")}/healthz`, {
      signal: AbortSignal.timeout(1000),
    });
    return {
      name: "qdrant",
      status: resp.ok ? "pass" : "warn",
      detail: resp.ok ? `Qdrant healthy (${qdrantUrl})` : `Qdrant responded ${resp.status}`,
    };
  } catch {
    return { name: "qdrant", status: "warn", detail: "Qdrant not running locally (OK if EE is remote)" };
  }
}

export async function checkRecentErrorRate(): Promise<CheckResult> {
  const now = Date.now();
  const cutoff = now - 86_400_000;
  const recent = (timestamp: string) => {
    const time = Date.parse(timestamp);
    return time > cutoff && time <= now;
  };
  let count = 0;
  // A rolling 24-hour window spans two UTC dates, including their sealed parts.
  for (const time of [cutoff, now]) {
    const day = new Date(time).toISOString().slice(0, 10);
    count += readDiagnosticEvents({ level: "error" }, day).filter((row) => recent(row.timestamp)).length;
  }
  try {
    const legacy = await readFile(path.join(muonroiHome(), "errors.log"), "utf-8");
    count += legacy.split("\n").filter((line) => recent(line.match(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z?/)?.[0] ?? "")).length;
  } catch (err) {
    // A clean installation has no legacy error file.
    logger.file("debug", "cli", "Doctor could not read legacy errors.log", { error: err });
  }
  return {
    name: "error_rate",
    status: count > 50 ? "fail" : count > 10 ? "warn" : "pass",
    detail: `${count} errors in last 24h`,
  };
}

// CQ-23: threshold for qualifying council sessions to trigger MCP nudge
const COUNCIL_MCP_NUDGE_THRESHOLD = 3;
const RESEARCH_KEYWORDS =
  /research|find\s|look\s*up|search\s|investigate|what\s+is\s|latest|current\s+version|news\s|documentation|compare\s/i;

async function checkCouncilMcpNudge(): Promise<CheckResult> {
  try {
    // 1. Check if tavily or playwright is enabled in MCP config
    const mcpServers = loadMcpServers();
    // McpServerConfig has: id, label, enabled, transport, command?, ...
    // Match tavily/playwright by id or label (case-insensitive)
    const serverNames = mcpServers.map((s) => `${s.id ?? ""} ${s.label ?? ""} ${s.command ?? ""}`.toLowerCase());
    const tavilyEnabled = serverNames.some((n) => n.includes("tavily"));
    const playwrightEnabled = serverNames.some((n) => n.includes("playwright") || n.includes("chrome"));

    if (tavilyEnabled && playwrightEnabled) {
      return { name: "council.mcp", status: "pass", detail: "tavily + playwright enabled" };
    }
    if (tavilyEnabled || playwrightEnabled) {
      const enabled = tavilyEnabled ? "tavily" : "playwright";
      return {
        name: "council.mcp",
        status: "pass",
        detail: `${enabled} enabled (partial MCP coverage)`,
      };
    }

    // 2. Query DB for [Council Memory] records with URL or research topics
    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT message_json FROM messages
         WHERE role = 'system'
           AND message_json LIKE '%[Council Memory]%'
         ORDER BY created_at DESC
         LIMIT 50`,
      )
      .all() as Array<{ message_json: string }>;

    let qualifyingCount = 0;
    for (const row of rows) {
      try {
        const content = (() => {
          try {
            const parsed = JSON.parse(row.message_json) as { content?: string };
            return typeof parsed.content === "string" ? parsed.content : row.message_json;
          } catch {
            return row.message_json;
          }
        })();

        if (!content.startsWith("[Council Memory] ")) continue;
        const record = JSON.parse(content.slice("[Council Memory] ".length)) as { topic?: string };
        const topic = record.topic ?? "";
        if (/https?:\/\//.test(topic) || RESEARCH_KEYWORDS.test(topic)) {
          qualifyingCount++;
        }
      } catch {
        /* skip malformed rows */
      }
    }

    if (qualifyingCount >= COUNCIL_MCP_NUDGE_THRESHOLD) {
      const missing = [!tavilyEnabled && "tavily", !playwrightEnabled && "playwright"].filter(Boolean).join(", ");
      return {
        name: "council.mcp",
        status: "warn",
        detail: [
          `${qualifyingCount} council session(s) ran URL/research topics without MCP enabled.`,
          `Missing: ${missing}.`,
          `Enable these in ~/.muonroi-cli/user-settings.json under "mcpServers"`,
          `to allow tavily internet search and playwright browser access during debates.`,
        ].join(" "),
      };
    }

    return {
      name: "council.mcp",
      status: "pass",
      detail:
        qualifyingCount === 0
          ? "No URL/research council sessions detected"
          : `${qualifyingCount} URL/research session(s) (threshold ${COUNCIL_MCP_NUDGE_THRESHOLD} not reached)`,
    };
  } catch {
    return {
      name: "council.mcp",
      status: "pass",
      detail: "council mcp check skipped (DB unavailable)",
    };
  }
}

/** Read-only journal evidence, not another network readiness probe. */
export function checkRuntimeIntegrations(): CheckResult {
  const snapshot = integrationHealth(24);
  const issues = snapshot.checks.filter((check) => check.status !== "ready");
  if (!snapshot.checks.length)
    return {
      name: "integrations.runtime",
      status: "warn",
      detail: "No recent integration observations; live readiness not checked.",
    };
  if (!issues.length)
    return {
      name: "integrations.runtime",
      status: "pass",
      detail: `Last recorded checks ready (${snapshot.observations} observations/24h); not a live probe or whole-system certification.`,
    };
  const detail = issues
    .slice(0, 6)
    .map((check) => {
      const observed = new Date(check.ts ?? NaN);
      const at = Number.isFinite(observed.getTime()) ? observed.toISOString() : "unknown";
      return `${check.component}/${check.check}=${check.status} (${check.failures}/${check.observations}; last ${at}${check.phase ? `; phase ${check.phase}` : ""}${Number.isFinite(check.durationMs) ? `; ${check.durationMs}ms` : ""})`;
    })
    .join("; ");
  return {
    name: "integrations.runtime",
    status: "warn",
    detail: `Recent recorded issues/24h: ${detail}. No live probe. MCP authentication needs sign-in/configuration; optional PIL failures do not block unrelated work.`,
  };
}

export async function runDoctor(): Promise<CheckResult[]> {
  return Promise.all([
    checkBunVersion(),
    checkOS(),
    checkKeyPresence(),
    checkAmbientKeyPolicy(),
    checkOllamaHealth(),
    checkDotnet(), // NEW — VERIFY F1: BB/.NET scaffold preflight
    checkEEDetailed(), // replaces checkEE() — CQ-16c
    checkBrainEmptiness(), // NEW — CQ-16d
    checkQdrant(),
    checkRecentErrorRate(),
    checkCouncilMcpNudge(), // NEW — CQ-23
    checkRuntimeIntegrations(),
  ]);
}
