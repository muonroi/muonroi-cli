/**
 * Shared harness for the message/seq alignment characterization tests.
 *
 * `Agent` keeps its messages and their SQLite seqs in one `ConversationState`.
 * These helpers drive REAL `processMessage` turns (real SQLite under a temp
 * HOME, a mocked language model) and then check that both still line up: same
 * length, and every non-null seq names a persisted row that holds that exact
 * message. Pattern: user-write-ahead-failure.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { expect, vi } from "vitest";
import { type InstalledMockHandle, installMockModel, type StreamChunks } from "../../agent-harness/mock-model.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { ENV_BY_PROVIDER } from "../../providers/keychain.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { Agent } from "../orchestrator.js";

export type StreamChunk = { type: string; content?: string };

interface AgentInternals {
  messages: ReadonlyArray<ModelMessage>;
  messageSeqs: ReadonlyArray<number | null>;
}

/** The agent's conversation read now: messages and seqs as two read-only arrays. */
export function internals(agent: Agent): AgentInternals {
  const conversation = agent.getConversationForTest();
  return { messages: conversation.view(), messageSeqs: conversation.seqs() };
}

/** First non-Claude catalog model that matches `filter` (never a hardcoded id). */
export async function pickCatalogModel(
  filter: (row: (typeof MODELS)[number]) => boolean = () => true,
): Promise<string> {
  // Whatever loadCatalog touches in process.env must not leak into the turn env.
  const envBefore = { ...process.env };
  try {
    await loadCatalog();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
    for (const [key, value] of Object.entries(envBefore)) if (process.env[key] !== value) process.env[key] = value;
  }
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

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Network backstop: any fetch to a non-local host throws. The mock model never
 * fetches; the catalog fixture server and the dead EE URL are on 127.0.0.1. A real
 * provider call from a test (the vision proxy did this once) fails loudly instead.
 */
export function blockRemoteFetch(): void {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch (err) {
      console.error(`[conversation-alignment] fetch with unparseable url blocked: ${(err as Error)?.message}`);
    }
    if (!LOCAL_HOSTS.has(host)) {
      throw new Error(`[conversation-alignment] blocked real network call to ${host || url} from a test`);
    }
    return realFetch(input, init);
  });
}

/** Provider credentials present in this process (machine env / loaded .env); hidden during a turn. */
const CREDENTIAL_ENV = /(_API_KEY|_AUTH_TOKEN|_ACCESS_TOKEN|_SECRET)$/;

/** Temp HOME + cwd + env isolation; the DB is reopened under the temp HOME. */
export function enterTurnEnv(
  extraEnv: Record<string, string> = {},
  extraSettings: Record<string, unknown> = {},
  userSettings?: Record<string, unknown>,
): TurnEnv {
  const cwd = process.cwd();
  const home = mkdtempSync(join(tmpdir(), "conversation-alignment-"));
  const env: Record<string, string> = {
    // Every provider "has" a key, as on a configured machine, but the value is a
    // fixture: model calls go to the mock, and blockRemoteFetch stops anything else.
    // (keychain.ts ignores values shorter than 20 chars.)
    ...Object.fromEntries(Object.values(ENV_BY_PROVIDER).map((name) => [name, "fixture-key-not-a-real-credential"])),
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
  // Real provider keys in process.env would let any non-mocked provider path
  // (vision proxy, title fallback, ...) reach a real API. Hide them for the turn.
  const credentials = Object.keys(process.env).filter(
    (key) => CREDENTIAL_ENV.test(key) && !key.startsWith("MUONROI_CATALOG") && !(key in env),
  );
  const previous = Object.fromEntries([...Object.keys(env), ...credentials].map((key) => [key, process.env[key]]));
  const restore = () => {
    closeDatabase();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.chdir(cwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  try {
    for (const key of credentials) delete process.env[key];
    Object.assign(process.env, env);
    blockRemoteFetch();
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
  const env = enterTurnEnv(opts.extraEnv, opts.settings, opts.userSettings);
  let mock: InstalledMockHandle | undefined;
  try {
    const modelId = opts.modelId ?? (await pickCatalogModel());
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
 *    `message_json` equals that in-memory message;
 *  - every persisted row of the session is referenced by some in-memory seq.
 *    The one allowed exception: rows below the latest compaction's
 *    `first_kept_seq` were summarized away on purpose (the summary message
 *    carries seq null), so the live view no longer references them.
 */
export function expectAligned(agent: Agent): void {
  const { messages, messageSeqs } = internals(agent);
  const dump = describeArrays(agent);
  expect(messageSeqs.length, `messages/messageSeqs length differ\n${dump}`).toBe(messages.length);
  const sessionId = agent.getSessionId();
  if (!sessionId) {
    expect(
      messageSeqs.every((seq) => seq === null),
      "non-null seqs but no session",
    ).toBe(true);
    return;
  }
  const db = getDatabase();
  const select = db.prepare("SELECT message_json FROM messages WHERE session_id = ? AND seq = ?");
  messageSeqs.forEach((seq, i) => {
    if (seq === null) return;
    const row = select.get(sessionId, seq) as { message_json: string } | undefined;
    expect(row, `seq ${seq} at index ${i} has no persisted row\n${dump}`).toBeDefined();
    expect(JSON.parse(row!.message_json), `seq ${seq} at index ${i} points at a different message\n${dump}`).toEqual(
      JSON.parse(JSON.stringify(messages[i])),
    );
  });
  const compaction = db
    .prepare("SELECT first_kept_seq FROM compactions WHERE session_id = ? ORDER BY id DESC LIMIT 1")
    .get(sessionId) as { first_kept_seq: number } | undefined;
  const summarizedBelow = compaction?.first_kept_seq ?? Number.NEGATIVE_INFINITY;
  const referenced = new Set(messageSeqs.filter((seq): seq is number => seq !== null));
  const orphans = persistedRows(agent)
    .filter((row) => !referenced.has(row.seq) && row.seq >= summarizedBelow)
    .map((row) => `${row.seq}:${row.role}:${row.message_json.slice(0, 60)}`);
  expect(orphans, `persisted rows no in-memory seq references\n${dump}`).toEqual([]);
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
