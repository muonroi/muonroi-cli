/** Decide whether a message continues a sub-session or starts another one. */
import { streamText } from "ai";
import { getModelInfo } from "../models/registry.js";
import { getProviderCapabilities, mergeProviderOptions } from "../providers/capabilities.js";
import { resolveModelRuntime } from "../providers/runtime.js";
import { getRoutedModelByTier } from "../router/peak-hour.js";
import {
  CLASSIFY_TIMEOUT_MS,
  NONREASONING_MAX_OUTPUT_TOKENS,
  REASONING_MAX_OUTPUT_TOKENS,
} from "./classifier-budget.js";

export type SubSessionAction = "DIRECT_ANSWER" | "ROTATE_SESSION" | "SPAWN_SUB_SESSION" | "ENTER_IDEAL";

export interface SubSessionRouteResult {
  action: SubSessionAction;
  confidence: number;
  reason: string;
}

const ROUTER_SYSTEM_PROMPT =
  "You are a routing controller for an AI coding agent. Your goal is to decide the execution strategy for the user's prompt based on the conversation history and metadata.\n\n" +
  "Analyze the user's prompt and select one of the following ACTIONS:\n" +
  '- "DIRECT_ANSWER": The prompt is informational, a quick question, a code review, an explanation, greeting, or thanks. No file creation/modification, test execution, or multi-turn tool runs are needed.\n' +
  '- "ROTATE_SESSION": The user is starting a completely new topic or task unrelated to the active discussion (e.g. "let\'s switch to writing a python script", "forget the previous bug, show me how to..."). OR, if the session size (metadata) exceeds the rotation threshold and the active task is completed or the prompt starts a new focus, choose ROTATE_SESSION to prune/summarize the context.\n' +
  '- "SPAWN_SUB_SESSION": The user wants to execute a multi-step task (e.g. "write tests for X and debug it", "refactor the storage layer", "implement feature Y", "fix all compile errors"). This requires running multiple tools (file edits, bash commands, searches).\n' +
  '- "ENTER_IDEAL": The user EXPLICITLY asks to enter the product-loop / "ideal" / build mode to plan+build what was just discussed (e.g. "ok đi vào ideal mode để làm những gì đã bàn", "go into ideal mode", "let\'s start building what we discussed now", "start the /ideal build"). Choose this ONLY for an explicit request to switch INTO ideal/product-loop/build mode; a normal task request (even a big one) is still SPAWN_SUB_SESSION, and a question is still DIRECT_ANSWER.\n\n' +
  "Response format: Reply with exactly one comma-separated line containing:\n" +
  "<ACTION>,<CONFIDENCE>,<REASON>\n\n" +
  "Examples:\n" +
  '- "DIRECT_ANSWER,0.95,Simple explanation of how the DB migration works."\n' +
  '- "ROTATE_SESSION,0.90,Complete shift to a different project/language."\n' +
  '- "ROTATE_SESSION,0.95,Session size exceeds threshold and current request starts a new task."\n' +
  '- "SPAWN_SUB_SESSION,0.98,Requires writing a test suite and fixing multiple files to get it green."\n' +
  '- "ENTER_IDEAL,0.96,User explicitly asked to enter ideal mode to build what was discussed."\n' +
  "No other text, only the comma-separated line.";

export async function classifySubSessionAction(
  modelId: string,
  prompt: string,
  contextInfo?: {
    currentChars: number;
    threshold: number;
    /**
     * Compact digest of recent conversation turns. The router's system prompt
     * says it decides "based on the conversation history" — without this the
     * history was never actually supplied and the router judged the prompt in
     * isolation, so a follow-up like "ok làm phần đó đi" could not be told apart
     * from a fresh unrelated task. Supplying it makes the claim true.
     */
    recentTurns?: string | null;
  },
  signal?: AbortSignal,
): Promise<SubSessionRouteResult | null> {
  // No regex pre-filter: the model decides the route for EVERY prompt, including
  // greetings/acks (which it routes to DIRECT_ANSWER). The old keyword/list
  // heuristic was removed (2026-07-07, no-regex rule) — a hardcoded whitelist
  // mis-handles the long tail of natural-language inputs the whole design moved
  // off of. On a null/failed model result the caller keeps the conservative
  // DIRECT_ANSWER default (a semantic default, not a regex guess).
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Zero-hardcode: query models catalog for a cheap fast-tier model under the same provider.
    const info = getModelInfo(modelId);
    const provider = info?.provider;
    const fastModel = provider
      ? getRoutedModelByTier("fast", provider) || getRoutedModelByTier("balanced", provider)
      : undefined;
    const classificationModelId = fastModel?.id ?? modelId;

    const runtime = resolveModelRuntime(classificationModelId, { stage: "pil" });
    const isReasoning = runtime.modelInfo?.reasoning === true;
    // Same flat safety-net ceiling as the main classifier (see CLASSIFY_TIMEOUT_MS).
    timer = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS);
    const combinedSignal = signal
      ? (AbortSignal.any?.([signal, controller.signal]) ?? controller.signal)
      : controller.signal;

    const dropMaxTokens = runtime.unsupportedParams?.includes("maxOutputTokens") === true;
    const maxOut = isReasoning ? REASONING_MAX_OUTPUT_TOKENS : NONREASONING_MAX_OUTPUT_TOKENS;

    // Same minimization as the main classifier (see the comment there): this is
    // also a fixed-shape throwaway call, so reasoning is pure latency. Two fixes
    // over the previous version: it no longer gates on the catalog `reasoning`
    // flag (z.ai's was wrong), and it passes `runtime.modelInfo` — it used to
    // pass `runtime.model` (the language model), so every field
    // buildProviderOptions reads was undefined and the override never applied.
    let providerOptions = runtime.providerOptions;
    if (runtime.modelInfo?.provider) {
      const cheapest = getProviderCapabilities(runtime.modelInfo.provider).buildProviderOptions({
        model: runtime.modelInfo,
        minimizeReasoning: true,
        ...(runtime.modelInfo.supportsReasoningEffort ? { reasoningEffort: "low" as const } : {}),
      });
      providerOptions = mergeProviderOptions(runtime.providerOptions, cheapest);
    }

    let promptWithContext = prompt.slice(0, 1000);
    if (contextInfo) {
      const recent = contextInfo.recentTurns?.trim();
      const historyBlock = recent
        ? `[CONVERSATION HISTORY — for context; the prompt may continue or reference it]\n${recent.slice(0, 800)}\n\n`
        : "";
      promptWithContext =
        `[SESSION METADATA]\n` +
        `Current session size: ${contextInfo.currentChars} characters.\n` +
        `Rotation threshold: ${contextInfo.threshold} characters.\n\n` +
        `${historyBlock}` +
        `[USER PROMPT]\n${promptWithContext}`;
    }

    const result = streamText({
      model: runtime.model,
      abortSignal: combinedSignal,
      system: ROUTER_SYSTEM_PROMPT,
      prompt: promptWithContext,
      ...(dropMaxTokens ? {} : { maxOutputTokens: maxOut }),
      ...(providerOptions ? { providerOptions } : {}),
    });

    let text = "";
    let reasoningText = "";
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") text += (part as any).textDelta ?? (part as any).text ?? "";
      else if (part.type === "reasoning-delta") reasoningText += (part as any).textDelta ?? (part as any).text ?? "";
    }

    const rawResult = text.trim() || reasoningText.trim();
    if (!rawResult) return null;

    const clean = rawResult.replace(/[`*"]/g, "").trim();
    const firstLine = clean.split(/\r?\n/)[0] ?? "";
    const parts = firstLine.split(",");
    if (parts.length < 2) return null;

    const action = parts[0].trim().toUpperCase() as SubSessionAction;
    const confidence = Number(parts[1].trim()) || 0.8;
    const reason = parts.slice(2).join(",").trim() || "No reason given";

    if (
      action === "DIRECT_ANSWER" ||
      action === "ROTATE_SESSION" ||
      action === "SPAWN_SUB_SESSION" ||
      action === "ENTER_IDEAL"
    ) {
      return { action, confidence, reason };
    }
    return null;
  } catch (err) {
    console.error(`[pil.llm-classify] classifySubSessionAction failed: ${(err as Error)?.message}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SubSessionRelatednessResult {
  related: boolean;
  confidence: number;
  reason: string;
}

const RELATEDNESS_SYSTEM_PROMPT =
  "You are deciding whether a NEW user request continues an ALREADY-RUNNING background task, or is a " +
  "different, unrelated task.\n\n" +
  "You will be given the ACTIVE TASK's original goal and the NEW REQUEST. Decide:\n" +
  '- "RELATED": the new request continues, refines, checks on, or follows up on the SAME active task ' +
  '(e.g. active task "fix the failing tests in src/auth", new request "also check the lint errors there" ' +
  'or "is it done yet?").\n' +
  '- "UNRELATED": the new request is a genuinely different task, topic, or target — even if it is the ' +
  'same KIND of task (e.g. active task "seal challenge precommit-working-set-drift", new request "tìm repo ' +
  'Python mới và dựng bài tới hết stage0" — a DIFFERENT challenge/repo, not a continuation).\n\n' +
  "Response format: Reply with exactly one comma-separated line containing:\n" +
  "<RELATED|UNRELATED>,<CONFIDENCE>,<REASON>\n\n" +
  "Examples:\n" +
  '- "RELATED,0.95,Same file and same bug, just asking for an additional check."\n' +
  '- "UNRELATED,0.9,Different repository and different challenge entirely."\n' +
  "No other text, only the comma-separated line.";

/**
 * Round 4 (G9): decide whether a NEW request should RESUME an already-active
 * background sub-session, or is a genuinely unrelated task that should fork a
 * fresh one instead. Mirrors `classifySubSessionAction`'s pattern exactly
 * (cheap fast-tier model, flat timeout, fail-safe-on-error).
 *
 * The caller decides what "fail-safe" means for ITS OWN default when this
 * returns `null` — see `shouldResumeSubSession` in orchestrator.ts, which
 * treats "could not determine relatedness" the same as "unrelated" (forks
 * fresh) rather than blindly resuming an old, possibly wrong, context.
 */
export async function classifySubSessionRelatedness(
  modelId: string,
  newRequest: string,
  activeGoal: string,
  signal?: AbortSignal,
): Promise<SubSessionRelatednessResult | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = getModelInfo(modelId);
    const provider = info?.provider;
    const fastModel = provider
      ? getRoutedModelByTier("fast", provider) || getRoutedModelByTier("balanced", provider)
      : undefined;
    const classificationModelId = fastModel?.id ?? modelId;

    const runtime = resolveModelRuntime(classificationModelId, { stage: "pil" });
    const isReasoning = runtime.modelInfo?.reasoning === true;
    timer = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS);
    const combinedSignal = signal
      ? (AbortSignal.any?.([signal, controller.signal]) ?? controller.signal)
      : controller.signal;

    const dropMaxTokens = runtime.unsupportedParams?.includes("maxOutputTokens") === true;
    const maxOut = isReasoning ? REASONING_MAX_OUTPUT_TOKENS : NONREASONING_MAX_OUTPUT_TOKENS;

    let providerOptions = runtime.providerOptions;
    if (runtime.modelInfo?.provider) {
      const cheapest = getProviderCapabilities(runtime.modelInfo.provider).buildProviderOptions({
        model: runtime.modelInfo,
        minimizeReasoning: true,
        ...(runtime.modelInfo.supportsReasoningEffort ? { reasoningEffort: "low" as const } : {}),
      });
      providerOptions = mergeProviderOptions(runtime.providerOptions, cheapest);
    }

    const prompt =
      `[ACTIVE TASK — the background sub-session's original goal]\n${activeGoal.slice(0, 800)}\n\n` +
      `[NEW REQUEST]\n${newRequest.slice(0, 1000)}`;

    const result = streamText({
      model: runtime.model,
      abortSignal: combinedSignal,
      system: RELATEDNESS_SYSTEM_PROMPT,
      prompt,
      ...(dropMaxTokens ? {} : { maxOutputTokens: maxOut }),
      ...(providerOptions ? { providerOptions } : {}),
    });

    let text = "";
    let reasoningText = "";
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") text += (part as any).textDelta ?? (part as any).text ?? "";
      else if (part.type === "reasoning-delta") reasoningText += (part as any).textDelta ?? (part as any).text ?? "";
    }

    const rawResult = text.trim() || reasoningText.trim();
    if (!rawResult) return null;

    const clean = rawResult.replace(/[`*"]/g, "").trim();
    const firstLine = clean.split(/\r?\n/)[0] ?? "";
    const parts = firstLine.split(",");
    if (parts.length < 2) return null;

    const verdict = parts[0].trim().toUpperCase();
    const confidence = Number(parts[1].trim()) || 0.8;
    const reason = parts.slice(2).join(",").trim() || "No reason given";

    if (verdict === "RELATED") return { related: true, confidence, reason };
    if (verdict === "UNRELATED") return { related: false, confidence, reason };
    return null;
  } catch (err) {
    console.error(`[pil.llm-classify] classifySubSessionRelatedness failed: ${(err as Error)?.message}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
