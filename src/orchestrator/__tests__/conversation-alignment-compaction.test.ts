/**
 * Characterization: compaction keeps messages and their seqs aligned.
 *
 * Runs the real `Agent.compactForContext` against real SQLite (pattern:
 * compaction-shrink-reload.test.ts). Only the summarizer model call is mocked.
 *  - compaction-alignment: the rebuilt view is aligned and every kept message
 *    keeps the seq it had before (the identity lookups at orchestrator.ts:3440/3670).
 *  - budget-sourceIndices: when the budget pass shrinks retained history, each
 *    shrunk message carries the seq of its source (orchestrator.ts:3771-3773).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelMessage } from "ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAnyTestModel,
  getTestProviderForModel,
  registerTestProviderFactories,
} from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { appendMessages, loadTranscriptState } from "../../storage/transcript.js";

vi.mock("../compaction.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compaction.js")>();
  return {
    ...actual,
    proposeCompaction: vi.fn(async () => null),
    generateCompactionSummary: vi.fn(async () => ({
      summary: "## Goal\nKeep the arrays aligned.",
      usage: { promptTokens: 1, completionTokens: 1 },
    })),
  };
});

import { __resetCompactionModelCooldownForTests } from "../compaction-model-cooldown.js";
import { Agent } from "../orchestrator.js";
import { blockRemoteFetch, expectAligned, internals } from "./conversation-alignment-harness.js";

let tmpHome: string;
let prevHome: string | undefined;
let prevProfile: string | undefined;

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

beforeEach(() => {
  // Only the summarizer is mocked: any other path that reaches the network fails loudly.
  blockRemoteFetch();
  __resetCompactionModelCooldownForTests();
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "conversation-alignment-compaction-"));
  prevHome = process.env.HOME;
  prevProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  // The fire-and-forget EE checkpoint extract enqueues offline; its directory must exist.
  fs.mkdirSync(path.join(tmpHome, ".muonroi-cli", "ee-offline-queue"), { recursive: true });
  closeDatabase();
  getDatabase();
});

afterEach(async () => {
  // Let the fire-and-forget EE writes land before the directory goes away.
  await new Promise((resolve) => setTimeout(resolve, 300));
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  closeDatabase();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevProfile;
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function turn(i: number, payloadWords: number): ModelMessage[] {
  return [
    { role: "user", content: `Question ${i}` },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: `REASONING_${i} ${"think ".repeat(payloadWords)}` },
        { type: "tool-call", toolCallId: `call_${i}`, toolName: "read_file", input: { path: `f${i}.ts` } },
      ],
    } as ModelMessage,
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `call_${i}`,
          toolName: "read_file",
          output: { type: "text", value: `RESULT_${i} ${"payload ".repeat(payloadWords)}` },
        },
      ],
    } as ModelMessage,
    { role: "assistant", content: `Answer ${i}: ${"context ".repeat(Math.ceil(payloadWords / 5))}` },
  ];
}

interface CompactableAgent {
  session: { id: string };
  compactForContext: (...args: unknown[]) => Promise<boolean>;
}

/** An Agent whose aligned history is persisted through the real appendMessages. */
function seededAgent(turns: number, payloadWords: number): { agent: Agent; a: CompactableAgent; modelId: string } {
  const modelId = getAnyTestModel();
  const agent = new Agent("fixture-key", undefined, modelId, undefined, {
    persistSession: true,
    executionRole: "infrastructure",
  });
  const a = agent as unknown as CompactableAgent;
  const conversation: ModelMessage[] = [];
  for (let i = 0; i < turns; i++) conversation.push(...turn(i, payloadWords));
  const seqs = appendMessages(a.session.id, conversation);
  agent.getConversationForTest().restore([...conversation], [...seqs]);
  expectAligned(agent);
  return { agent, a, modelId };
}

const compact = (a: CompactableAgent, modelId: string, contextWindow: number) =>
  a.compactForContext(
    getTestProviderForModel(modelId),
    "You are a helpful assistant.",
    contextWindow,
    new AbortController().signal,
    undefined,
    true,
  );

function shrinkLevel(sessionId: string): number {
  const row = getDatabase()
    .prepare("SELECT shrink_json FROM compactions WHERE session_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(sessionId) as { shrink_json: string | null } | undefined;
  return row?.shrink_json ? (JSON.parse(row.shrink_json) as { level: number }).level : 0;
}

/**
 * Alignment against the persisted EFFECTIVE view (loadTranscriptState replays the
 * stored shrink spec). A shrunk message intentionally differs from its raw row,
 * so the raw-row comparison of `expectAligned` cannot apply to it.
 */
function expectAlignedWithEffectiveView(agent: Agent): void {
  const { messages, messageSeqs } = internals(agent);
  expect(messageSeqs.length).toBe(messages.length);
  const effective = loadTranscriptState(agent.getSessionId()!);
  const bySeq = new Map<number, ModelMessage>();
  effective.seqs.forEach((seq, i) => {
    if (seq !== null) bySeq.set(seq, effective.messages[i]!);
  });
  messageSeqs.forEach((seq, i) => {
    if (seq === null) return;
    expect(bySeq.has(seq), `seq ${seq} (index ${i}) missing from the persisted effective view`).toBe(true);
    expect(JSON.stringify(messages[i]), `seq ${seq} (index ${i})`).toBe(JSON.stringify(bySeq.get(seq)));
  });
}

describe("compaction-alignment", () => {
  it("rebuilds an aligned view and the kept tail keeps its original seqs", async () => {
    const { agent, a, modelId } = seededAgent(30, 400);
    const before = new Map<ModelMessage, number | null>();
    internals(agent).messages.forEach((m, i) => {
      before.set(m, internals(agent).messageSeqs[i]!);
    });

    // A roomy window keeps the retained tail under the budget (level 0).
    expect(await compact(a, modelId, 200_000)).toBe(true);
    expect(shrinkLevel(a.session.id), "fixture must stay under the budget so the kept tail is unshrunk").toBe(0);

    const { messages, messageSeqs } = internals(agent);
    expect(messages.length).toBeLessThan(before.size);
    let kept = 0;
    messages.forEach((m, i) => {
      if (!before.has(m)) {
        expect(messageSeqs[i], `host-built message at index ${i} must not claim a persisted seq`).toBeNull();
        return;
      }
      kept++;
      expect(messageSeqs[i], `kept message at index ${i} changed seq`).toBe(before.get(m));
    });
    expect(kept).toBeGreaterThan(0);
    expectAligned(agent);
    await agent.cleanup();
  }, 30_000);
});

describe("budget-sourceIndices", () => {
  it("maps seqs through sourceIndices when the budget pass shrinks retained history", async () => {
    const { agent, a, modelId } = seededAgent(40, 1500);
    const rawBySeq = new Map<number, ModelMessage>();
    internals(agent).messageSeqs.forEach((seq, i) => {
      rawBySeq.set(seq!, internals(agent).messages[i]!);
    });

    // A tight window forces the budget pass (same fixture as compaction-shrink-reload.test.ts).
    expect(await compact(a, modelId, 30_000)).toBe(true);
    expect(shrinkLevel(a.session.id), "fixture must trigger the budget pass").toBeGreaterThanOrEqual(1);

    const { messages, messageSeqs } = internals(agent);
    expect(messageSeqs.length).toBe(messages.length);
    let shrunk = 0;
    const persisted: number[] = [];
    messages.forEach((m, i) => {
      const seq = messageSeqs[i];
      if (seq === null || seq === undefined) return;
      persisted.push(seq);
      const source = rawBySeq.get(seq)!;
      expect(source, `seq ${seq} has no source row`).toBeDefined();
      expect(m.role, `seq ${seq} role`).toBe(source.role);
      const ids = (x: ModelMessage) =>
        Array.isArray(x.content) ? (x.content as Array<{ toolCallId?: string }>).map((p) => p.toolCallId ?? null) : [];
      expect(ids(m).filter(Boolean), `seq ${seq} tool-call ids`).toEqual(ids(source).filter(Boolean));
      if (m !== source) shrunk++;
    });
    expect(shrunk, "the budget pass must have replaced some retained messages").toBeGreaterThan(0);
    expect(persisted, "retained seqs keep their order").toEqual([...persisted].sort((x, y) => x - y));
    expectAlignedWithEffectiveView(agent);
    await agent.cleanup();
  }, 30_000);
});
