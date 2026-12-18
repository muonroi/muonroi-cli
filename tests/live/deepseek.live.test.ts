/**
 * tests/live/deepseek.live.test.ts
 *
 * Live smoke test for DeepSeek provider (via OpenAI-compatible adapter).
 * Run with: PROV_LIVE=1 MUONROI_TEST_ALLOW_NET=1 DEEPSEEK_API_KEY=... bunx vitest run tests/live/deepseek.live.test.ts
 *
 * Skipped when PROV_LIVE is not 1. With PROV_LIVE=1 a missing key throws (the suite's
 * setup scrubs ambient keys unless MUONROI_TEST_ALLOW_NET=1), so it never skips silently.
 */
import { describe, expect, it } from "vitest";
import { createAdapter } from "../../src/providers/adapter.js";
import type { StreamChunk } from "../../src/providers/types.js";

const LIVE = process.env.PROV_LIVE === "1";
if (LIVE && !process.env.DEEPSEEK_API_KEY) {
  throw new Error(
    "[live] PROV_LIVE=1 but DEEPSEEK_API_KEY is missing — the test setup scrubs ambient keys and blocks egress unless MUONROI_TEST_ALLOW_NET=1 is set",
  );
}
const RUN = LIVE;
const dx = RUN ? describe : describe.skip;

dx("PROV-deepseek live smoke", () => {
  it('streams a one-token reply for "Say hi" using deepseek-chat', async () => {
    const adapter = createAdapter("deepseek", {
      apiKey: process.env.DEEPSEEK_API_KEY!,
      model: "deepseek-chat",
      baseURL: "https://api.deepseek.com/v1",
    });

    const collected: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      messages: [{ role: "user", content: "Say hi in one word." }],
    })) {
      collected.push(chunk);
    }

    const textChunks = collected.filter((c) => c.kind === "text-delta");
    expect(textChunks.length).toBeGreaterThanOrEqual(1);
    expect(collected.some((c) => c.kind === "finish")).toBe(true);
  }, 30_000);
});
