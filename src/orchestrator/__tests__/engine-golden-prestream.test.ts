/**
 * Golden transcripts for MessageProcessor.run's PRE-STREAM path
 * (message-processor.ts): budget-flag stripping, the routing and PIL
 * telemetry rows, the text-only-model vision notice, the orchestrator spend-cap
 * HALT and the persisted user row. Each test drives a REAL Agent turn (temp
 * HOME, real SQLite, mocked language model — conversation-alignment-harness.ts)
 * so the message-processor split can prove every move commit
 * behaviour-preserving end to end; message-processor-characterization.test.ts
 * pins the same path with recorder deps.
 */
import { describe, expect, it, vi } from "vitest";
import { textOnlyStream } from "../../agent-harness/mock-model.js";
import type { StreamChunk as EngineChunk } from "../../types/index.js";
import { createHarness, interactionEvents, persistedRows } from "./conversation-alignment-harness.js";
import { toTranscript } from "./engine-transcript.js";

const flags = vi.hoisted(() => ({ halt: false, textOnly: false }));

vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));
vi.mock("../../providers/vision-proxy.js", async (original) => {
  const real = await original<typeof import("../../providers/vision-proxy.js")>();
  return {
    ...real,
    needsVisionProxy: (model: string) => flags.textOnly || real.needsVisionProxy(model),
    planImageHandlingForTextOnlyModel: async () => ({ strategy: "unavailable", notice: "VISION_UNAVAILABLE_FIXTURE" }),
    proxyVision: async () => {
      throw new Error("[engine-golden-prestream] proxyVision must not run in tests: it calls real providers");
    },
  };
});
vi.mock("../../router/decide.js", async (original) => {
  const real = await original<typeof import("../../router/decide.js")>();
  return {
    ...real,
    decide: (async (...args: Parameters<typeof real.decide>) =>
      flags.halt ? { model: "HALT", reason: "fixture-spend-cap" } : real.decide(...args)) as typeof real.decide,
  };
});

/** Pre-stream interaction rows (the engine goldens pin the rest). */
const PRESTREAM_INTERACTIONS = new Set(["pil", "user_message", "routing", "dedup"]);

async function runPrestream(opts: {
  message: string;
  images?: Array<{ path: string; mediaType: string; base64: string }>;
  agentOptions?: Record<string, unknown>;
}) {
  const h = await createHarness({ streams: [textOnlyStream("PRESTREAM_DONE")], agentOptions: opts.agentOptions });
  const g = globalThis as Record<string, unknown>;
  const previous = g.__muonroiAgentRuntime;
  const toasts: string[] = [];
  g.__muonroiAgentRuntime = {
    emitEvent: (e: { kind?: string; text?: string }) => {
      if (e.kind === "toast") toasts.push(`toast:${e.text}`);
    },
  };
  try {
    const chunks = (await h.run(opts.message, opts.images)) as EngineChunk[];
    const scrub = (s: string) => s.split(h.env.home).join("<HOME>").split(h.modelId).join("<MODEL>");
    return {
      transcript: toTranscript(chunks, h.env.home).map(scrub),
      toasts,
      interactions: interactionEvents(h.agent)
        .filter((e) => PRESTREAM_INTERACTIONS.has(e.type))
        .map((e) => (e.subtype ? `${e.type}/${e.subtype}` : e.type)),
      userRows: persistedRows(h.agent)
        .filter((r) => r.role === "user")
        .map((r) => scrub(JSON.stringify((JSON.parse(r.message_json) as { content: unknown }).content))),
      modelCalls: h.mock.calls.length,
    };
  } finally {
    g.__muonroiAgentRuntime = previous;
    await h.dispose();
  }
}

describe("MessageProcessor pre-stream golden — real Agent turns", () => {
  it("plain turn: PIL, user-message and routing rows, then one persisted user row", async () => {
    expect(await runPrestream({ message: "summarize the fixture please" })).toMatchInlineSnapshot(`
      {
        "interactions": [
          "pil/background-start",
          "user_message",
          "routing/default",
        ],
        "modelCalls": 2,
        "toasts": [],
        "transcript": [
          "content:"PRESTREAM_DONE"",
          "done",
        ],
        "userRows": [
          ""summarize the fixture please"",
        ],
      }
    `);
  }, 60_000);

  it("strips --budget-rounds before persisting and announces the explicit ceiling", async () => {
    expect(await runPrestream({ message: "summarize the fixture --budget-rounds 2" })).toMatchInlineSnapshot(`
      {
        "interactions": [
          "pil/background-start",
          "user_message",
          "routing/default",
        ],
        "modelCalls": 2,
        "toasts": [
          "toast:override active: ceiling 2, default was 10 (task=general/size=medium)",
        ],
        "transcript": [
          "content:"PRESTREAM_DONE"",
          "done",
        ],
        "userRows": [
          ""summarize the fixture"",
        ],
      }
    `);
  }, 60_000);

  it("a text-only model with no vision backend gets the unavailable notice on the turn", async () => {
    flags.textOnly = true;
    try {
      expect(
        await runPrestream({
          message: "describe this image",
          images: [{ path: "/fixture.png", mediaType: "image/png", base64: "iVBORw0KGgo=" }],
          agentOptions: { executionRole: "worker" },
        }),
      ).toMatchInlineSnapshot(`
        {
          "interactions": [
            "pil/background-start",
            "user_message",
            "routing/default",
          ],
          "modelCalls": 2,
          "toasts": [],
          "transcript": [
            "content:"[Vision: cannot analyze images — no vision API key or vision model available]\\nPRESTREAM_DONE"",
            "done",
          ],
          "userRows": [
            ""describe this image\\n\\nVISION_UNAVAILABLE_FIXTURE"",
          ],
        }
      `);
    } finally {
      flags.textOnly = false;
    }
  }, 60_000);

  it("the orchestrator refuses on a spend-cap HALT without calling a model", async () => {
    flags.halt = true;
    try {
      expect(await runPrestream({ message: "do the expensive thing" })).toMatchInlineSnapshot(`
        {
          "interactions": [
            "pil/background-start",
            "user_message",
          ],
          "modelCalls": 0,
          "toasts": [],
          "transcript": [
            "content:"Request refused: the selected orchestrator model exceeds the configured spend cap (fixture-spend-cap). No model was substituted.\\n"",
          ],
          "userRows": [],
        }
      `);
    } finally {
      flags.halt = false;
    }
  }, 60_000);
});
