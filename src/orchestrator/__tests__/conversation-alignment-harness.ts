/**
 * Shared harness for the message/seq alignment characterization tests.
 *
 * `Agent` keeps `messages` and `messageSeqs` as two parallel arrays. These
 * helpers drive REAL `processMessage` turns (real SQLite under a temp HOME, a
 * mocked language model) and then check that the two arrays still line up:
 * same length, and every non-null seq names a persisted row that holds that
 * exact message. Pattern: user-write-ahead-failure.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { expect, vi } from "vitest";
import { type InstalledMockHandle, installMockModel, type StreamChunks } from "../../agent-harness/mock-model.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

export type StreamChunk = { type: string; content?: string };

interface AgentInternals {
  messages: ModelMessage[];
  messageSeqs: Array<number | null>;
}

export function internals(agent: Agent): AgentInternals {
  return agent as unknown as AgentInternals;
}

/** First non-Claude catalog model that matches `filter` (never a hardcoded id). */
export async function pickCatalogModel(
  filter: (row: (typeof MODELS)[number]) => boolean = () => true,
): Promise<string> {
  await loadCatalog();
  const chosen = MODELS.find(
    (row) =>
      row.provider &&
      row.contextWindow >= 128000 &&
      row.supportsClientTools !== false &&
      !row.id.startsWith("claude") &&
      filter(row),
  );
  if (!chosen) throw new Error("[conversation-alignment] no eligible catalog fixture model");
  return chosen.id;
}

export interface TurnEnv {
  home: string;
  restore(): void;
}

/** Temp HOME + cwd + env isolation; the DB is reopened under the temp HOME. */
export function enterTurnEnv(
  extraEnv: Record<string, string> = {},
  extraSettings: Record<string, unknown> = {},
  userSettings?: Record<string, unknown>,
): TurnEnv {
  const cwd = process.cwd();
  const home = mkdtempSync(join(tmpdir(), "conversation-alignment-"));
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    MUONROI_CLI_HOME: home,
    MUONROI_AUTH_DIR: join(home, "auth"),
    MUONROI_ENV_FILE: join(home, ".env"),
    MUONROI_FLOW_NATIVE: "0",
    MUONROI_SILENT_ROTATION_THRESHOLD: "10000000",
    MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
    MUONROI_DISABLE_GROUNDING_CHECK: "1",
    ...extraEnv,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const restore = () => {
    closeDatabase();
    vi.restoreAllMocks();
    process.chdir(cwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  try {
    Object.assign(process.env, env);
    process.chdir(home);
    closeDatabase();
    mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
    writeFileSync(
      join(home, ".muonroi-cli/settings.json"),
      JSON.stringify({ routerSubSessions: false, peakHourPolicy: { enabled: false }, ...extraSettings }),
    );
    writeFileSync(join(home, "fixture.txt"), "FIXTURE_FILE_CONTENT\n");
    // MUONROI_CLI_HOME=home, so the user settings file lives directly in it.
    if (userSettings) writeFileSync(join(home, "user-settings.json"), JSON.stringify(userSettings));
  } catch (err) {
    console.error(`[conversation-alignment] env setup failed: ${(err as Error)?.message}`);
    restore();
    throw err;
  }
  return { home, restore };
}

export interface Harness {
  agent: Agent;
  modelId: string;
  mock: InstalledMockHandle;
  env: TurnEnv;
  run(message: string, images?: Parameters<Agent["processMessage"]>[2]): Promise<StreamChunk[]>;
  dispose(): Promise<void>;
}

export async function createHarness(opts: {
  streams: StreamChunks[];
  modelId?: string;
  maxToolRounds?: number;
  persistSession?: boolean;
  extraEnv?: Record<string, string>;
  /** Project settings (`<cwd>/.muonroi-cli/settings.json`). */
  settings?: Record<string, unknown>;
  /** User settings (`$MUONROI_CLI_HOME/user-settings.json`). */
  userSettings?: Record<string, unknown>;
  agentOptions?: Record<string, unknown>;
}): Promise<Harness> {
  const modelId = opts.modelId ?? (await pickCatalogModel());
  const env = enterTurnEnv(opts.extraEnv, opts.settings, opts.userSettings);
  let mock: InstalledMockHandle | undefined;
  try {
    mock = installMockModel({ fixture: { autoClassify: true, stream: opts.streams } });
    const agent = new Agent("fixture-key", undefined, modelId, opts.maxToolRounds ?? 8, {
      persistSession: opts.persistSession ?? true,
      permissionMode: "yolo",
      ...opts.agentOptions,
    });
    const installed = mock;
    return {
      agent,
      modelId,
      mock: installed,
      env,
      async run(message, images) {
        const chunks: StreamChunk[] = [];
        for await (const chunk of agent.processMessage(message, undefined, images)) chunks.push(chunk as StreamChunk);
        return chunks;
      },
      async dispose() {
        try {
          await agent.cleanup();
        } catch (err) {
          console.error(`[conversation-alignment] agent cleanup failed: ${(err as Error)?.message}`);
        }
        installed.uninstall();
        env.restore();
      },
    };
  } catch (err) {
    console.error(`[conversation-alignment] harness setup failed: ${(err as Error)?.message}`);
    mock?.uninstall();
    env.restore();
    throw err;
  }
}

/** A readable dump of both arrays, for assertion messages. */
export function describeArrays(agent: Agent): string {
  const { messages, messageSeqs } = internals(agent);
  const rows = messages.map((m, i) => {
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return `  [${i}] seq=${messageSeqs[i] === undefined ? "<missing>" : messageSeqs[i]} ${m.role}: ${text.slice(0, 70)}`;
  });
  return `messages=${messages.length} seqs=${messageSeqs.length}\n${rows.join("\n")}`;
}

/**
 * The alignment invariant:
 *  - `messages.length === messageSeqs.length`;
 *  - every non-null seq names a persisted row (current session) whose
 *    `message_json` equals that in-memory message.
 */
export function expectAligned(agent: Agent): void {
  const { messages, messageSeqs } = internals(agent);
  const dump = describeArrays(agent);
  expect(messageSeqs.length, `messages/messageSeqs length differ\n${dump}`).toBe(messages.length);
  const sessionId = agent.getSessionId();
  const persisted = messageSeqs.filter((seq): seq is number => seq !== null);
  if (persisted.length === 0) return;
  expect(sessionId, "non-null seqs but no session").toBeTruthy();
  const select = getDatabase().prepare("SELECT message_json FROM messages WHERE session_id = ? AND seq = ?");
  messageSeqs.forEach((seq, i) => {
    if (seq === null) return;
    const row = select.get(sessionId, seq) as { message_json: string } | undefined;
    expect(row, `seq ${seq} at index ${i} has no persisted row\n${dump}`).toBeDefined();
    expect(JSON.parse(row!.message_json), `seq ${seq} at index ${i} points at a different message\n${dump}`).toEqual(
      JSON.parse(JSON.stringify(messages[i])),
    );
  });
}

/** Persisted rows of the current session, oldest first. */
export function persistedRows(agent: Agent): Array<{ seq: number; role: string; message_json: string }> {
  return getDatabase()
    .prepare("SELECT seq, role, message_json FROM messages WHERE session_id = ? ORDER BY seq")
    .all(agent.getSessionId()) as Array<{ seq: number; role: string; message_json: string }>;
}

/** `event_type[/event_subtype]` of every interaction-log row of the current session, oldest first. */
export function interactionEvents(
  agent: Agent,
): Array<{ type: string; subtype: string | null; model: string | null; meta: string }> {
  const rows = getDatabase()
    .prepare(
      "SELECT event_type, event_subtype, model, metadata_json FROM interaction_logs WHERE session_id = ? ORDER BY id",
    )
    .all(agent.getSessionId()) as Array<{
    event_type: string;
    event_subtype: string | null;
    model: string | null;
    metadata_json: string;
  }>;
  return rows.map((r) => ({
    type: r.event_type,
    subtype: r.event_subtype,
    model: r.model,
    meta: r.metadata_json ?? "",
  }));
}
