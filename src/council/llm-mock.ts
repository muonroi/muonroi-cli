// One job: the --mock-llm bypass for council calls — the `__muonroiMockLlm` global
// declaration and the accessor every CouncilLLM method checks before a real provider call.

// ── Mock-LLM bypass (agent harness / E2E tests) ──────────────────────────────
//
// When `globalThis.__muonroiMockLlm` is set (injected by --mock-llm startup),
// council LLM calls are short-circuited through the mock fixture rather than
// hitting a real provider.  This mirrors the hook already present in
// src/providers/adapter.ts for the streaming path.

declare global {
  // biome-ignore lint/suspicious/noExplicitAny: intentionally untyped global
  var __muonroiMockLlm: any;
}

export function getMockLlm(): { complete(req: { prompt: string }): Promise<{ text: string }> } | null {
  // biome-ignore lint/suspicious/noExplicitAny: intentionally untyped global access
  return (globalThis as any).__muonroiMockLlm ?? null;
}
