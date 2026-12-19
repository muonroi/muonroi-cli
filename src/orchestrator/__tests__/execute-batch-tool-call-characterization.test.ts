/**
 * execute-batch-tool-call-characterization.test.ts — pins the CURRENT behaviour
 * of the batch sub-agent's tool executor before it moves out of orchestrator.ts
 * (Agent split phase 2, cluster B). It is unreachable through the Phase 0 batch
 * stubs (`createBatch` always throws first, batch-api-stubs-characterization.test.ts),
 * so it was 0/14 covered at b0d48e76; its four arms are tested directly here.
 *
 * Arms: unavailable tool (missing / provider-defined / no execute), invalid JSON
 * arguments, a successful execute, and a throwing execute (reported, or rethrown
 * when the signal is aborted).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage, ToolSet } from "ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import type { ToolCall } from "../../types/index.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";
import { executeBatchToolCall } from "../task-request-batch.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let modelId: string;
let home: string;
let cwd: string;
let agent: AnyAgent;

/** The executor under test; the only line that names where it lives. */
const execute = (tools: ToolSet, call: ToolCall, messages: ModelMessage[], signal?: AbortSignal) =>
  executeBatchToolCall(tools, call, messages, signal);

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== modelId);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  cwd = process.cwd();
  home = mkdtempSync(join(tmpdir(), "batch-exec-"));
  process.chdir(home);
  agent = new Agent("fixture-key", undefined, modelId, 5, { persistSession: false, executionRole: "infrastructure" });
});

afterEach(async () => {
  await agent.cleanup();
  process.chdir(cwd);
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function call(name: string, args: string): ToolCall {
  return { id: "call-1", type: "function", function: { name, arguments: args } } as ToolCall;
}

const MESSAGES: ModelMessage[] = [{ role: "user", content: "probe" }];

describe("executeBatchToolCall", () => {
  it("reports a missing, provider-defined or execute-less tool as unavailable, with raw-or-parsed input", async () => {
    const tools = {
      provided: { type: "provider", execute: vi.fn() },
      inert: { description: "no execute" },
    } as unknown as ToolSet;

    expect(await execute(tools, call("absent", '{"a":1}'), MESSAGES)).toStrictEqual({
      input: { a: 1 },
      result: { success: false, output: 'Tool "absent" is unavailable in batch mode.' },
    });
    expect(await execute(tools, call("provided", "not json"), MESSAGES)).toStrictEqual({
      input: "not json",
      result: { success: false, output: 'Tool "provided" is unavailable in batch mode.' },
    });
    expect(await execute(tools, call("inert", ""), MESSAGES)).toStrictEqual({
      input: {},
      result: { success: false, output: 'Tool "inert" is unavailable in batch mode.' },
    });
    expect((tools.provided as unknown as { execute: ReturnType<typeof vi.fn> }).execute).not.toHaveBeenCalled();
  });

  it("returns the raw arguments and the parse error for invalid JSON, without executing", async () => {
    const run = vi.fn();
    const tools = { t: { execute: run } } as unknown as ToolSet;

    const out = await execute(tools, call("t", "{bad"), MESSAGES);

    let parseError = "";
    try {
      JSON.parse("{bad");
    } catch (err) {
      parseError = (err as Error).message;
    }
    expect(out).toStrictEqual({
      input: "{bad",
      result: { success: false, output: `Tool "t" received invalid JSON arguments: ${parseError}` },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("executes with the parsed input, call id, messages and signal, and converts the output", async () => {
    const run = vi.fn(async () => ({ success: true, output: "done" }));
    const tools = { t: { execute: run } } as unknown as ToolSet;
    const signal = new AbortController().signal;

    const out = await execute(tools, call("t", '{"path":"a.ts"}'), MESSAGES, signal);

    expect(run).toHaveBeenCalledWith(
      { path: "a.ts" },
      { toolCallId: "call-1", messages: MESSAGES, abortSignal: signal },
    );
    expect(out.input).toStrictEqual({ path: "a.ts" });
    expect(out.result).toMatchObject({ success: true, output: "done", error: undefined });
  });

  it("blank arguments execute with an empty object", async () => {
    const run = vi.fn(async (_input: unknown) => "plain text");
    const tools = { t: { execute: run } } as unknown as ToolSet;

    const out = await execute(tools, call("t", "   "), MESSAGES);

    expect(run.mock.calls[0]![0]).toStrictEqual({});
    expect(out).toStrictEqual({ input: {}, result: { success: true, output: "plain text" } });
  });

  it("reports a throwing execute as a failed result when the signal is not aborted", async () => {
    const tools = {
      t: {
        execute: vi.fn(async () => {
          throw new Error("disk full");
        }),
      },
    } as unknown as ToolSet;

    expect(await execute(tools, call("t", '{"x":2}'), MESSAGES, new AbortController().signal)).toStrictEqual({
      input: { x: 2 },
      result: { success: false, output: 'Tool "t" failed: disk full' },
    });
    expect(await execute(tools, call("t", '{"x":2}'), MESSAGES)).toStrictEqual({
      input: { x: 2 },
      result: { success: false, output: 'Tool "t" failed: disk full' },
    });
  });

  it("rethrows the execute error when the signal is aborted", async () => {
    const boom = new Error("aborted mid-tool");
    const tools = {
      t: {
        execute: vi.fn(async () => {
          throw boom;
        }),
      },
    } as unknown as ToolSet;
    const controller = new AbortController();
    controller.abort();

    await expect(execute(tools, call("t", "{}"), MESSAGES, controller.signal)).rejects.toBe(boom);
  });
});
